import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchLiteratureConfig: vi.fn(),
  saveLiteratureConfig: vi.fn(),
  testLiteratureConnectivity: vi.fn(),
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
  testLiteratureConnectivity: (...args: unknown[]) => mocks.testLiteratureConnectivity(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        'literature.loading': '加载配置中…',
        'literature.optional': '选填',
        'literature.saved': '配置已保存',
        'literature.save': '保存',
        'literature.resetDefault': '恢复默认',
        'literature.testConnectivity': '测试连通性',
        'literature.toggleSecret': '显示或隐藏密钥',
        'literature.channelsAvailable': '{{available}}/{{total}} 可用',
        'literature.status.institutionConnected': '已连接机构权限',
        'literature.channel.ready': '就绪',
        'literature.channel.notConnected': '未连接',
        'literature.tabs.ariaLabel': '论文下载器配置分类',
        'literature.tabs.status': '通道状态',
        'literature.tabs.basic': '基础设置',
        'literature.tabs.institution': '机构订阅',
        'literature.tabs.tdm': '出版商 TDM',
        'literature.disciplines.all': '全部',
        'literature.disciplines.medicine': '医学',
        'literature.disciplines.cs': '计算机',
        'literature.disciplines.general': '综合',
        'literature.groups.general': '通用综合',
        'literature.groups.medicine': '医学与生命科学',
        'literature.groups.cs': '计算机与 AI',
        'literature.groups.institution_tdm': '机构与出版商',
        'literature.fields.defaultDiscipline': '默认学科',
        'literature.fields.email': '科研邮箱',
        'literature.fields.ncbiApiKey': 'NCBI API Key',
        'literature.fields.ezproxyPrefix': 'EZproxy 前缀',
        'literature.fields.openUrlResolver': 'OpenURL 1.0 解析地址',
        'literature.fields.browserSession': '机构浏览器会话',
        'literature.fields.elsevierApiKey': 'Elsevier API Key',
        'literature.fields.wileyTdmToken': 'Wiley TDM Token',
        'literature.fields.springerApiKey': 'Springer Nature API Key',
        'literature.browserSession.ready': '已就绪',
        'literature.browserSession.idle': '未登录',
        'literature.browserSession.openLogin': '打开登录窗口',
        'literature.errors.openLoginFailed': '无法打开登录窗口，请检查机构地址后重试',
        'literature.errors.openLoginInvalidUrl': '机构地址无效，请填写以 https:// 开头的完整地址',
      };
      const template = map[key] ?? key;
      if (!options) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
        String(options[token] ?? ''),
      );
    },
  }),
}));

import { LiteraturePluginConfigSection } from './LiteraturePluginConfigSection';

describe('LiteraturePluginConfigSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tauri = false;
    mocks.fetchLiteratureConfig.mockResolvedValue({
      success: true,
      config: {
        email: 'researcher@fudan.edu.cn',
        defaultDiscipline: 'all',
        ncbiApiKey: 'ncbi-key-1',
      },
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    });
    mocks.saveLiteratureConfig.mockImplementation(async (cfg: unknown) => ({
      success: true,
      config: cfg,
      configPath: '/home/user/.agenteam/plugins/literature/config.json',
      browserSessionReady: false,
    }));
    mocks.testLiteratureConnectivity.mockResolvedValue({
      success: true,
      checkedAt: '2026-12-08T16:00:00.000Z',
      channels: [
        { id: 'openalex', name: 'OpenAlex', group: 'general', ok: true, configured: true },
        { id: 'crossref', name: 'Crossref', group: 'general', ok: true, configured: true },
        { id: 'unpaywall', name: 'Unpaywall', group: 'general', ok: true, configured: true },
        { id: 'semantic-scholar', name: 'Semantic Scholar', group: 'general', ok: true, configured: true },
        { id: 'pubmed', name: 'PubMed', group: 'medicine', ok: true, configured: true },
        { id: 'europe-pmc', name: 'Europe PMC', group: 'medicine', ok: true, configured: true },
        { id: 'biorxiv-medrxiv', name: 'bioRxiv·medRxiv', group: 'medicine', ok: true, configured: true },
        { id: 'arxiv', name: 'arXiv', group: 'cs', ok: true, configured: true },
        { id: 'openreview', name: 'OpenReview', group: 'cs', ok: true, configured: true },
        { id: 'dblp', name: 'DBLP', group: 'cs', ok: true, configured: true },
        { id: 'institution-proxy', name: '机构代理', group: 'institution_tdm', ok: false, configured: false },
        { id: 'elsevier', name: 'Elsevier', group: 'institution_tdm', ok: false, configured: false },
        { id: 'wiley', name: 'Wiley', group: 'institution_tdm', ok: false, configured: false },
        { id: 'springer', name: 'Springer', group: 'institution_tdm', ok: false, configured: false },
      ],
    });
  });

  it('switches defaultDiscipline, masks/reveals secrets, tests discipline-grouped connectivity, and saves config', async () => {
    render(<LiteraturePluginConfigSection />);

    await waitFor(() => {
      expect(screen.getByText('OpenAlex')).toBeInTheDocument();
    });

    // Status is the default rail section and lists every discipline group.
    expect(screen.getByRole('tab', { name: '通道状态' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('10/14 可用')).toBeInTheDocument();

    // Switch to the basic settings section before editing the discipline.
    fireEvent.click(screen.getByRole('tab', { name: '基础设置' }));
    fireEvent.click(screen.getByRole('radio', { name: '医学' }));
    expect(screen.getByRole('radio', { name: '医学' })).toHaveAttribute('aria-checked', 'true');

    // Secret field defaults to masked password and toggles to text
    const ncbiInput = screen.getByLabelText('NCBI API Key') as HTMLInputElement;
    expect(ncbiInput.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: '显示或隐藏密钥' }));
    expect(ncbiInput.type).toBe('text');

    // Run connectivity test and verify 4 discipline groups render
    fireEvent.click(screen.getByRole('button', { name: '测试连通性' }));
    await waitFor(() => {
      expect(screen.getByText('通用综合')).toBeInTheDocument();
      expect(screen.getByText('医学与生命科学')).toBeInTheDocument();
      expect(screen.getByText('计算机与 AI')).toBeInTheDocument();
      expect(screen.getByText('机构与出版商')).toBeInTheDocument();
      expect(screen.getByText('OpenAlex')).toBeInTheDocument();
      expect(screen.getByText('bioRxiv·medRxiv')).toBeInTheDocument();
      expect(screen.getByText('OpenReview')).toBeInTheDocument();
    });

    // Switch to Institution tab and fill EZproxy
    fireEvent.click(screen.getByRole('tab', { name: '机构订阅' }));
    fireEvent.change(screen.getByLabelText('EZproxy 前缀'), {
      target: { value: 'https://ezproxy.fudan.edu.cn/login?url=' },
    });
    expect(screen.getByRole('tab', { name: '机构订阅' })).toHaveAttribute(
      'data-institution-connected',
      'true',
    );
    expect(screen.getByText('已连接机构权限')).toBeInTheDocument();

    // Save config
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(mocks.saveLiteratureConfig).toHaveBeenCalledWith({
        email: 'researcher@fudan.edu.cn',
        defaultDiscipline: 'medicine',
        ncbiApiKey: 'ncbi-key-1',
        institution: {
          ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
        },
      });
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('配置已保存');
  });

  it('opens the institution sign-in URL through the shell plugin, defaulting to https', async () => {
    mocks.tauri = true;
    mocks.shellOpen.mockResolvedValue(undefined);
    render(<LiteraturePluginConfigSection />);
    await waitFor(() => {
      expect(screen.getByText('OpenAlex')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: '机构订阅' }));
    fireEvent.change(screen.getByLabelText('EZproxy 前缀'), {
      target: { value: 'ezproxy.fudan.edu.cn/login?url=' },
    });
    fireEvent.click(screen.getByRole('button', { name: '打开登录窗口' }));

    await waitFor(() => {
      expect(mocks.shellOpen).toHaveBeenCalledWith(
        `https://ezproxy.fudan.edu.cn/login?url=${encodeURIComponent('https://scholar.google.com')}`,
      );
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('shows an error toast when the sign-in window cannot be opened', async () => {
    mocks.tauri = true;
    mocks.shellOpen.mockRejectedValue(new Error('no shell handler'));
    render(<LiteraturePluginConfigSection />);
    await waitFor(() => {
      expect(screen.getByText('OpenAlex')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: '机构订阅' }));
    fireEvent.click(screen.getByRole('button', { name: '打开登录窗口' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('无法打开登录窗口，请检查机构地址后重试');
    });
  });

  it('rejects a non-HTTP(S) institution URL instead of silently doing nothing', async () => {
    mocks.tauri = true;
    render(<LiteraturePluginConfigSection />);
    await waitFor(() => {
      expect(screen.getByText('OpenAlex')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: '机构订阅' }));
    fireEvent.change(screen.getByLabelText('EZproxy 前缀'), {
      target: { value: 'javascript:alert(1)' },
    });
    fireEvent.click(screen.getByRole('button', { name: '打开登录窗口' }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('机构地址无效，请填写以 https:// 开头的完整地址');
    });
    expect(mocks.shellOpen).not.toHaveBeenCalled();
  });
});
