import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { MailSettingsState } from '@/config/services/mailAccountService';
import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { PluginDetailDrawer } from './PluginDetailDrawer';

const mocks = vi.hoisted(() => ({
  getMailSettings: vi.fn(),
  setMailAccessPolicy: vi.fn(),
  authorizeMailTask: vi.fn(),
  revokeMailTask: vi.fn(),
  addMailAccount: vi.fn(),
  testMailConnection: vi.fn(),
  setMailAccountEnabled: vi.fn(),
  removeMailAccount: vi.fn(),
  setGmailOAuthClient: vi.fn(),
  removeGmailOAuthClient: vi.fn(),
  beginGmailOAuth: vi.fn(),
  completeGmailOAuth: vi.fn(),
  cancelGmailOAuth: vi.fn(),
  openExternal: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/config/services/mailAccountService', () => ({
  MAIL_PROVIDERS: ['gmail', 'netease163', 'qq'] as const,
  isMailCommandError: (err: unknown) => typeof err === 'object' && err !== null && 'code' in err,
  getMailSettings: (...args: unknown[]) => mocks.getMailSettings(...args),
  setMailAccessPolicy: (...args: unknown[]) => mocks.setMailAccessPolicy(...args),
  authorizeMailTask: (...args: unknown[]) => mocks.authorizeMailTask(...args),
  revokeMailTask: (...args: unknown[]) => mocks.revokeMailTask(...args),
  addMailAccount: (...args: unknown[]) => mocks.addMailAccount(...args),
  testMailConnection: (...args: unknown[]) => mocks.testMailConnection(...args),
  setMailAccountEnabled: (...args: unknown[]) => mocks.setMailAccountEnabled(...args),
  removeMailAccount: (...args: unknown[]) => mocks.removeMailAccount(...args),
  setGmailOAuthClient: (...args: unknown[]) => mocks.setGmailOAuthClient(...args),
  removeGmailOAuthClient: (...args: unknown[]) => mocks.removeGmailOAuthClient(...args),
  beginGmailOAuth: (...args: unknown[]) => mocks.beginGmailOAuth(...args),
  completeGmailOAuth: (...args: unknown[]) => mocks.completeGmailOAuth(...args),
  cancelGmailOAuth: (...args: unknown[]) => mocks.cancelGmailOAuth(...args),
}));

vi.mock('@/utils/openExternal', () => ({
  openExternal: (...args: unknown[]) => mocks.openExternal(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn(),
  }),
}));

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: vi.fn(),
}));

const MAIL_PLUGIN: UnifiedPluginView = {
  id: 'mail',
  name: '邮箱连接器',
  description: '连接邮箱账户进行搜索、读信、取附件与保存草稿',
  category: 'official',
  origin: 'official',
  enabled: true,
  effectiveEnabled: true,
  protected: false,
  status: 'needs_config',
  setup: { authKind: 'mail_accounts' },
  capabilities: {
    skills: ['agenteam-mail'],
    commands: [],
    mcpServers: [],
    cliTools: [],
    hooks: [],
  },
  developerMeta: { wrapperKind: 'bundle' },
};

describe('PluginDetailDrawer — Official Mail Connector', () => {
  let state: MailSettingsState;

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    state = {
      accounts: [
        {
          name: 'work',
          provider: 'netease163',
          address: 'work@163.com',
          auth: 'password',
          enabled: true,
          authorizedAtMs: null,
          authorizationExpiresAtMs: null,
          reauthorizationRequired: false,
        },
      ],
      gmailOAuthClientId: null,
      accessPolicy: {
        allowPrivateIm: false,
        allowSameTeamDelegation: false,
        allowSafeAttachmentsInAuthorizedContexts: false,
      },
      authorizedTaskViews: [
        {
          taskId: 'task-stale-1',
          taskName: '每日发票汇总',
          workspaceId: 'team-finance',
          allowSafeAttachments: true,
          authorizedAtMs: 1000,
          status: 'stale',
        },
      ],
      candidateTasks: [
        {
          taskId: 'task-new-1',
          taskName: '每周账单抓取',
          workspaceId: 'team-finance',
          alreadyAuthorized: false,
        },
      ],
    };
    mocks.getMailSettings.mockImplementation(async () => state);
    mocks.setMailAccessPolicy.mockImplementation(
      async (
        allowPrivateIm: boolean,
        allowSameTeamDelegation: boolean,
        allowSafeAttachmentsInAuthorizedContexts?: boolean,
      ) => {
        state = {
          ...state,
          accessPolicy: {
            allowPrivateIm,
            allowSameTeamDelegation,
            allowSafeAttachmentsInAuthorizedContexts:
              allowSafeAttachmentsInAuthorizedContexts ?? false,
          },
        };
        return state;
      },
    );
    mocks.authorizeMailTask.mockImplementation(async (taskId: string) => {
      state = {
        ...state,
        authorizedTaskViews: [
          ...(state.authorizedTaskViews ?? []).filter((t) => t.taskId !== taskId),
          {
            taskId,
            taskName: taskId === 'task-new-1' ? '每周账单抓取' : '每日发票汇总',
            workspaceId: 'team-finance',
            allowSafeAttachments: true,
            authorizedAtMs: 2000,
            status: 'active',
          },
        ],
        candidateTasks: (state.candidateTasks ?? []).map((t) =>
          t.taskId === taskId ? { ...t, alreadyAuthorized: true } : t,
        ),
      };
      return state;
    });
    mocks.revokeMailTask.mockImplementation(async (taskId: string) => {
      state = {
        ...state,
        authorizedTaskViews: (state.authorizedTaskViews ?? []).filter((t) => t.taskId !== taskId),
      };
      return state;
    });
    mocks.testMailConnection.mockResolvedValue(undefined);
    mocks.addMailAccount.mockImplementation(async (name, provider, address) => {
      const created = {
        name,
        provider,
        address,
        auth: 'password' as const,
        enabled: true,
        authorizedAtMs: null,
        authorizationExpiresAtMs: null,
        reauthorizationRequired: false,
      };
      state = { ...state, accounts: [...state.accounts, created] };
      return created;
    });
    mocks.setMailAccountEnabled.mockImplementation(async (accountName, enabled) => {
      state = {
        ...state,
        accounts: state.accounts.map((a) => (a.name === accountName ? { ...a, enabled } : a)),
      };
      return state;
    });
    mocks.removeMailAccount.mockImplementation(async (accountName) => {
      state = {
        ...state,
        accounts: state.accounts.filter((a) => a.name !== accountName),
      };
      return state;
    });
  });

  it('renders inline mail account management inside PluginDetailDrawer without redundant prose', async () => {
    const onMailAccountsChanged = vi.fn();
    render(
      <PluginDetailDrawer
        plugin={MAIL_PLUGIN}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
        onMailAccountsChanged={onMailAccountsChanged}
      />,
    );

    expect(await screen.findByText('work')).toBeInTheDocument();
    expect(screen.getByText('work@163.com')).toBeInTheDocument();
    // Minimalist copy check: no legacy long intro or network note paragraphs
    expect(screen.queryByText(/AgenTeam 不发送、不删除/)).not.toBeInTheDocument();
    expect(screen.queryByText(/邮件连接遵守限制模式/)).not.toBeInTheDocument();

    // Test existing connection
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(mocks.testMailConnection).toHaveBeenCalledWith('work'));

    // Add a QQ account
    fireEvent.click(screen.getByRole('radio', { name: 'QQ 邮箱' }));
    fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: 'personal' } });
    fireEvent.change(screen.getByLabelText('邮箱地址'), { target: { value: 'me@qq.com' } });
    fireEvent.change(screen.getByLabelText('客户端授权码'), { target: { value: 'secret-code' } });
    fireEvent.click(screen.getByRole('button', { name: '添加并测试' }));

    await waitFor(() => expect(mocks.addMailAccount).toHaveBeenCalledWith('personal', 'qq', 'me@qq.com', 'secret-code'));
    expect(await screen.findByText('personal')).toBeInTheDocument();
    expect(onMailAccountsChanged).toHaveBeenCalled();

    // Remove account via confirmation dialog
    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]);
    const confirmButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => expect(mocks.removeMailAccount).toHaveBeenCalledWith('work'));
  });

  it('scopes Google OAuth to Gmail and shows concise auth-code guides with external links for NetEase 163 and QQ', async () => {
    render(
      <PluginDetailDrawer
        plugin={MAIL_PLUGIN}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(await screen.findByText('work')).toBeInTheDocument();

    // Default provider is Gmail: Google OAuth is visible and no NetEase/QQ auth-code guide is shown
    expect(screen.getByText('Google OAuth 授权')).toBeInTheDocument();
    expect(document.querySelector('[data-mail-auth-code-guide]')).toBeNull();

    // Switch to NetEase 163: hide Google OAuth and render concise 163 guide + external link
    fireEvent.click(screen.getByRole('radio', { name: '网易 163' }));
    expect(screen.queryByText('Google OAuth 授权')).not.toBeInTheDocument();
    expect(document.querySelector('[data-mail-auth-code-guide="netease163"]')).not.toBeNull();
    expect(screen.getByText('设置 → POP3/SMTP/IMAP → 开启 IMAP 获取授权密码')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '前往网易邮箱' }));
    expect(mocks.openExternal).toHaveBeenCalledWith('https://mail.163.com');

    // Switch to QQ Mail: hide Google OAuth and render concise QQ guide + official guide link
    fireEvent.click(screen.getByRole('radio', { name: 'QQ 邮箱' }));
    expect(screen.queryByText('Google OAuth 授权')).not.toBeInTheDocument();
    expect(document.querySelector('[data-mail-auth-code-guide="qq"]')).not.toBeNull();
    expect(screen.getByText('设置 → 账号 → POP3/IMAP → 开启 IMAP 生成授权码')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看教程' }));
    expect(mocks.openExternal).toHaveBeenCalledWith(
      'https://wx.mail.qq.com/list/readtemplate?name=app_intro.html#/agreement/authorizationCode',
    );

    // Switch back to Gmail: Google OAuth returns and auth-code guide disappears
    fireEvent.click(screen.getByRole('radio', { name: 'Gmail' }));
    expect(screen.getByText('Google OAuth 授权')).toBeInTheDocument();
    expect(document.querySelector('[data-mail-auth-code-guide]')).toBeNull();
  });

  it('renders both read-only access policy toggles defaulting to off, persists changes, and rolls back on failure', async () => {
    render(
      <PluginDetailDrawer
        plugin={MAIL_PLUGIN}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(await screen.findByText('work')).toBeInTheDocument();
    const privateImSwitch = screen.getByRole('switch', { name: '允许本人 1v1 私聊 IM 访问（仅只读）' });
    const sameTeamSwitch = screen.getByRole('switch', { name: '允许同团队受托跨会话访问（仅只读）' });
    expect(privateImSwitch).toHaveAttribute('aria-checked', 'false');
    expect(sameTeamSwitch).toHaveAttribute('aria-checked', 'false');

    // Toggle allowPrivateIm on -> persists via cmd_mail_set_access_policy
    fireEvent.click(privateImSwitch);
    await waitFor(() => expect(mocks.setMailAccessPolicy).toHaveBeenCalledWith(true, false, false));
    expect(privateImSwitch).toHaveAttribute('aria-checked', 'true');
    expect(sameTeamSwitch).toHaveAttribute('aria-checked', 'false');

    // Toggle allowSameTeamDelegation on when IPC fails -> rolls back and shows error toast
    mocks.setMailAccessPolicy.mockRejectedValueOnce({ code: 'internal', detail: 'write failed' });
    fireEvent.click(sameTeamSwitch);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(sameTeamSwitch).toHaveAttribute('aria-checked', 'false');
    expect(privateImSwitch).toHaveAttribute('aria-checked', 'true');
  });

  it('renders safe attachment toggle defaulting to off and authorized scheduled tasks management', async () => {
    render(
      <PluginDetailDrawer
        plugin={MAIL_PLUGIN}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(await screen.findByText('work')).toBeInTheDocument();
    const safeAttachmentSwitch = screen.getByRole('switch', {
      name: '允许在已授权私聊/受托会话落盘安全附件（PDF/OFD/图片）',
    });
    expect(safeAttachmentSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(safeAttachmentSwitch);
    await waitFor(() => expect(mocks.setMailAccessPolicy).toHaveBeenCalledWith(false, false, true));
    expect(safeAttachmentSwitch).toHaveAttribute('aria-checked', 'true');

    // Existing stale authorized task can be re-authorized or revoked
    expect(screen.getByText('已授权定时任务')).toBeInTheDocument();
    expect(screen.getByText('每日发票汇总')).toBeInTheDocument();
    expect(screen.getByText('任务内容已变更，需重新授权')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
    await waitFor(() => expect(mocks.authorizeMailTask).toHaveBeenCalledWith('task-stale-1', true));
    expect(await screen.findByText('生效中')).toBeInTheDocument();

    // Add a new authorized scheduled task via picker + confirmation dialog
    fireEvent.click(screen.getByRole('button', { name: '添加授权任务' }));
    expect(screen.getByText('每周账单抓取')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '授权' }));
    fireEvent.click(screen.getByRole('button', { name: '确认授权' }));
    await waitFor(() => expect(mocks.authorizeMailTask).toHaveBeenCalledWith('task-new-1', true));

    // Revoke authorized task
    fireEvent.click(screen.getAllByRole('button', { name: '撤销' })[0]);
    await waitFor(() => expect(mocks.revokeMailTask).toHaveBeenCalled());
  });
});
