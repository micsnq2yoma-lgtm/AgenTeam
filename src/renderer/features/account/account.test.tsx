import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, listener: (e: { payload: unknown }) => void) => {
    mocks.listener = listener;
    return { unlisten: vi.fn(), isRegistered: () => true };
  },
}));

import AccountEntry from './AccountEntry';
import { accountDisplayName, maskIdentity } from './accountDisplay';
import { __resetAccountStoreForTest, getAccountSnapshot, retainAccountProjection } from './accountStore';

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
  function renderEntry(onOpen = vi.fn()) {
    render(
      <ToastProvider>
        <AccountEntry expanded onOpenAccountSettings={onOpen} />
      </ToastProvider>,
    );
    return onOpen;
  }

  it('sends a signed-out user to account settings', async () => {
    mocks.invoke.mockResolvedValue(signedOut);
    const onOpen = renderEntry();
    await userEvent.click(await screen.findByRole('button', { name: '登录' }));
    expect(onOpen).toHaveBeenCalled();
  });

  it('shows the signed-in name and signs out from the menu', async () => {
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
    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_logout');
    expect(await screen.findByRole('button', { name: '登录' })).toBeInTheDocument();
  });

  it('asks an expired login to sign in again', async () => {
    mocks.invoke.mockResolvedValue({ ...signedIn, state: 'needsRelogin' });
    const onOpen = renderEntry();
    await userEvent.click(await screen.findByRole('button', { name: '重新登录' }));
    expect(onOpen).toHaveBeenCalled();
  });
});
