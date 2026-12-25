import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchLiteratureConfig: vi.fn(),
  saveLiteratureConfig: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  shellOpen: vi.fn(),
  tauri: false,
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.tauri,
}));

vi.mock('@tauri-apps/plugin-shell', () => ({
  open: (...args: unknown[]) => mocks.shellOpen(...args),
}));

vi.mock('@/api/literatureConfig', () => ({
  fetchLiteratureConfig: (...args: unknown[]) => mocks.fetchLiteratureConfig(...args),
  saveLiteratureConfig: (...args: unknown[]) => mocks.saveLiteratureConfig(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}));

import {
  LiteraturePluginConfigSection,
  resolveInstitutionLoginUrl,
} from './LiteraturePluginConfigSection';

const FORBIDDEN_TERMS = [
  'needs_confirm',
  'Profile',
  'Polite',
  'TDM',
  'Keychain',
  '{host_dashed}',
  '_quarantine',
  '五重校验',
  '无损',
  '物理阻断',
  '车道',
  '隔离浏览器',
  'FilePreviewModal',
] as const;

describe('LiteraturePluginConfigSection (Literature v2.0 minimalist drawer)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tauri = false;
    mocks.fetchLiteratureConfig.mockResolvedValue({
      success: true,
      config: {
        defaultDiscipline: 'all',
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: true, last4: '4f9a' },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.saveLiteratureConfig.mockImplementation(async (payload: Record<string, unknown>) => ({
      success: true,
      config: {
        email: payload.email,
        defaultDiscipline: payload.defaultDiscipline ?? 'all',
        institution: payload.institution,
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: Array.isArray(payload.clearSecrets) && payload.clearSecrets.includes('elsevierApiKey')
          ? { configured: false }
          : { configured: true, last4: '4f9a' },
        wileyTdmToken: { configured: false },
        springerApiKey:
          payload.tdm && typeof payload.tdm === 'object' && (payload.tdm as Record<string, string>).springerApiKey
            ? {
                configured: true,
                last4: String((payload.tdm as Record<string, string>).springerApiKey).slice(-4),
              }
            : { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: payload.clearInstitutionSession ? false : false,
    }));
  });

  it('renders only the single School row (neutral unset state) and collapsed Advanced toggle with zero V1 bloat', async () => {
    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('学校')).toBeInTheDocument();
    });

    // Unset state is neutral gray, no warning or green dots
    const statusBadge = screen.getByTestId('literature-school-status');
    expect(statusBadge).toHaveAttribute('data-school-state', 'unset');
    expect(statusBadge).toHaveTextContent('未设置');

    // Advanced is collapsed by default
    const advToggle = screen.getByRole('button', { name: /高级/ });
    expect(advToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText(/联系邮箱/)).not.toBeInTheDocument();

    // V1 four-tab rail and Save/Reset/Test buttons must NOT exist
    expect(screen.queryByRole('tab', { name: '通道状态' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '基础设置' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '机构订阅' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复默认' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '测试连通性' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存配置' })).not.toBeInTheDocument();

    // Zero forbidden terms
    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('auto-saves school selection, recognizes EZProxy domain from a single library URL, and never exposes plaintext secrets', async () => {
    const { container } = render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('学校')).toBeInTheDocument();
    });

    // Pick school -> auto-saves immediately without any global Save button
    fireEvent.click(screen.getByRole('button', { name: '选择学校' }));
    fireEvent.click(screen.getByRole('button', { name: '北京大学' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            schoolName: '北京大学',
          }),
        }),
      );
    });

    // Expand Advanced
    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    expect(screen.getByRole('button', { name: /高级/ })).toHaveAttribute('aria-expanded', 'true');

    // Secret row displays only name + last4, never plaintext
    expect(screen.getByText('Elsevier')).toBeInTheDocument();
    expect(screen.getByText('••••4f9a')).toBeInTheDocument();

    // Update a new key inline -> auto-saves and masks immediately
    fireEvent.click(screen.getByTestId('literature-key-edit-springerApiKey'));
    const secretInput = screen.getByTestId('literature-key-input-springerApiKey') as HTMLInputElement;
    expect(secretInput.type).toBe('password');
    fireEvent.change(secretInput, { target: { value: 'sk-springer-live-9876' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          tdm: expect.objectContaining({ springerApiKey: 'sk-springer-live-9876' }),
        }),
      );
    });
    expect(container.textContent).not.toContain('sk-springer-live-9876');
    expect(screen.getByText('••••9876')).toBeInTheDocument();

    // Remove Elsevier key via clearSecrets
    fireEvent.click(screen.getByTestId('literature-key-remove-elsevierApiKey'));
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          clearSecrets: ['elsevierApiKey'],
        }),
      );
    });

    // Single library link input automatically recognizes EZProxy domain and auto-saves on blur
    const libInput = screen.getByLabelText(/图书馆链接/);
    fireEvent.change(libInput, {
      target: { value: 'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41591-024-02901-4' },
    });
    expect(screen.getByTestId('literature-recognized-domain')).toHaveTextContent(
      'ezproxy.lib.pku.edu.cn',
    );
    fireEvent.blur(libInput);

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          institution: expect.objectContaining({
            ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
          }),
        }),
      );
    });

    // Contact email auto-saves on blur
    const emailInput = screen.getByLabelText(/联系邮箱/);
    fireEvent.change(emailInput, { target: { value: 'researcher@pku.edu.cn' } });
    fireEvent.blur(emailInput);
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'researcher@pku.edu.cn',
        }),
      );
    });

    // Zero forbidden terms even with Advanced expanded
    const renderedText = container.textContent ?? '';
    for (const term of FORBIDDEN_TERMS) {
      expect(renderedText).not.toContain(term);
    }
  });

  it('shows logged-in status when browserSessionReady is true and clears login via clearInstitutionSession', async () => {
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '北京大学',
          ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: true,
    });

    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByTestId('literature-school-status')).toHaveAttribute(
        'data-school-state',
        'logged',
      );
    });
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('已登录');

    fireEvent.click(screen.getByRole('button', { name: /高级/ }));
    fireEvent.click(screen.getByRole('button', { name: '清除登录' }));

    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          clearInstitutionSession: true,
        }),
      );
    });
    expect(screen.getByTestId('literature-school-status')).toHaveAttribute(
      'data-school-state',
      'relogin_needed',
    );
    expect(screen.getByTestId('literature-school-status')).toHaveTextContent('需要重新登录');
  });

  it('opens the institution login URL via Tauri shell and rejects unsafe non-HTTP(S) URLs', async () => {
    mocks.tauri = true;
    mocks.shellOpen.mockResolvedValue(undefined);
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '复旦大学',
          ezproxyPrefix: 'ezproxy.fudan.edu.cn/login?url=',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });

    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '登录学校' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '登录学校' }));
    await waitFor(() => {
      expect(mocks.shellOpen).toHaveBeenCalledWith(
        `https://ezproxy.fudan.edu.cn/login?url=${encodeURIComponent('https://scholar.google.com')}`,
      );
    });

    // Reject unsafe non-HTTP(S) schemes cleanly without opening shell
    expect(resolveInstitutionLoginUrl({ ezproxyPrefix: 'javascript:alert(1)' })).toBeNull();
    expect(resolveInstitutionLoginUrl({ libraryUrl: 'file:///etc/passwd' })).toBeNull();
  });

  it('blocks clicking school login when persisted URL uses an unsafe javascript: or file: scheme', async () => {
    mocks.tauri = true;
    mocks.fetchLiteratureConfig.mockResolvedValueOnce({
      success: true,
      config: {
        defaultDiscipline: 'all',
        institution: {
          schoolName: '复旦大学',
          ezproxyPrefix: 'javascript:alert(1)',
        },
      },
      secrets: {
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });

    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '登录学校' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '登录学校' }));
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        '学校链接格式无效，请检查以 https:// 开头的完整网址',
      );
    });
    expect(mocks.shellOpen).not.toHaveBeenCalled();
  });
});
