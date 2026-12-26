import { TASK_ALIGNMENT_SKILL_REQUIREMENT } from "../../shared/systemSkills";
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import type { PermissionMode, Provider } from '@/config/types';
import { i18n } from '@/i18n';
import * as sessionClient from '@/api/sessionClient';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { MANAGED_BROWSER_MCP_ID } from '../../shared/browserTools';
import { OFFICIAL_TOOLS } from '../../shared/official-tools';
import { MANAGED_CODEX_PROVIDER } from '../../shared/config-types';
import {
  ANTIGRAVITY_PERMISSION_MODES,
  CC_PERMISSION_MODES,
  CODEX_PERMISSION_MODES,
} from '../../shared/types/runtime';
import * as EgressRestriction from './EgressRestriction';
import SimpleChatInput, { type SimpleChatInputHandle } from './SimpleChatInput';
import type { SimpleChatInputProps } from './chat-input/types';
import { ToastProvider } from './Toast';

const pickerMocks = vi.hoisted(() => ({
  fetchUnifiedPlugins: vi.fn(),
  toggleUnifiedPlugin: vi.fn(),
}));

const workspaceMocks = vi.hoisted(() => ({
  modelCatalogStatus: 'ready' as 'ready' | 'loading' | 'error',
  discovery: vi.fn(),
  service: {
    isAvailable: true,
    importBase64Files: vi.fn(),
    copyPaths: vi.fn(),
    addGitignore: vi.fn(),
    prepareUserImageAttachments: vi.fn(),
    searchFiles: vi.fn(),
    searchFilesPage: vi.fn(),
    listSlashCommands: vi.fn(),
  },
}));

const textOnlyImageFallbackProvider = {
  id: 'xiaomi-mimo',
  name: 'Xiaomi MiMo',
  vendor: 'Xiaomi',
  cloudProvider: '模型官方',
  type: 'api',
  primaryModel: 'mimo-v2.5-pro',
  isBuiltin: true,
  config: {},
  models: [{
    model: 'mimo-v2.5-pro',
    modelName: 'MiMo V2.5 Pro',
    inputModalities: ['text'],
  }],
} as Provider;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: workspaceMocks.discovery }));
vi.mock('@/api/unifiedPlugins', () => ({
  fetchUnifiedPlugins: pickerMocks.fetchUnifiedPlugins,
  toggleUnifiedPlugin: pickerMocks.toggleUnifiedPlugin,
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: { chatSendShortcut: 'enter' }, projects: [{ id: "advisor", path: "/other/advisor", name: "advisor" }], managedCodexModelCatalogStatus: workspaceMocks.modelCatalogStatus }),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => workspaceMocks.service,
}));

function unifiedMcpPlugin(overrides: {
  id: string;
  name: string;
  description?: string;
  needsConfig?: boolean;
}): import('../../shared/unifiedPlugin').UnifiedPluginView {
  return {
    id: overrides.id,
    name: overrides.name,
    description: overrides.description ?? overrides.name,
    category: 'community',
    origin: 'marketplace',
    enabled: true,
    effectiveEnabled: true,
    protected: false,
    capabilities: {
      skills: [],
      commands: [],
      mcpServers: [overrides.id.slice('mcp:'.length)],
      cliTools: [],
      hooks: [],
    },
    status: overrides.needsConfig ? 'needs_config' : 'ready',
    ...(overrides.needsConfig
      ? {
          setup: {
            authKind: 'env_keys' as const,
            envFields: [{ key: 'API_KEY', label: 'API_KEY', configured: false, secret: true }],
          },
        }
      : {}),
    developerMeta: { wrapperKind: 'mcp-service' },
  };
}

it('toggles fast mode on a capable Codex model', () => {
  const change = vi.fn();
  function Input() {
    const [fast, setFast] = useState(false);
    return <SimpleChatInput runtime="codex" isLoading={false} onSend={vi.fn()}
      selectedModel="sol" runtimeModels={[{ value: 'sol', displayName: 'Sol', supportsFastMode: true }]}
      codexFastMode={fast} onCodexFastModeChange={value => { change(value); setFast(value); }} />;
  }
  render(<ToastProvider><ImagePreviewProvider><Input /></ImagePreviewProvider></ToastProvider>);
  const button = screen.getByRole('button', { name: i18n.t('chat:input.fastMode') });
  expect(button.parentElement).toHaveClass('gap-2');
  expect(button).toHaveClass('-ml-1.5', 'h-7', 'w-7', 'shrink-0');
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(button.querySelector('svg')?.getAttribute('fill')).toBe('none');
  expect(button.querySelector('path')?.getAttribute('d')).toBe('M13 3v7h6l-8 11v-7H5z');
  fireEvent.click(button);
  expect(change).toHaveBeenCalledWith(true);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(button.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
  expect(button.querySelector('path')?.getAttribute('d')).toBe('M13 3v7h6l-8 11v-7H5z');
});

it.each(['builtin', 'codex'] as const)('hides unavailable fast mode on %s', runtime => {
  renderInput({ runtime, selectedModel: 'sol', onCodexFastModeChange: vi.fn(),
    runtimeModels: [{ value: 'sol', displayName: 'Sol', supportsFastMode: runtime === 'builtin' }] });
  expect(screen.queryByRole('button', { name: i18n.t('chat:input.fastMode') })).toBeNull();
});

function renderInput(props: Partial<React.ComponentProps<typeof SimpleChatInput>> = {}) {
  const onSend = vi.fn();
  const { pluginPicker, ...rest } = props;
  render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput
          runtime="codex"
          isLoading={false}
          onSend={onSend}
          {...rest}
          pluginPicker={{
            mode: 'workspace',
            agentId: 'agent-1',
            workspacePath: '/work',
            onToggle: vi.fn(async () => ({ ok: true })),
            ...pluginPicker,
          }}
        />
      </ImagePreviewProvider>
    </ToastProvider>,
  );
  return onSend;
}

describe('SimpleChatInput send paths', () => {
  it.each([false, true])('stops only the main turn when busy, otherwise the review (busy=%s)', isLoading => {
    const onStop = vi.fn();
    const onStopReview = vi.fn();
    renderInput({ isLoading, onStop, onStopReview });
    fireEvent.click(document.querySelector('[data-stop-square]')!.closest('button')!);
    expect(onStop).toHaveBeenCalledTimes(Number(isLoading));
    expect(onStopReview).toHaveBeenCalledTimes(Number(!isLoading));
  });

  it.each([
    ['launcher', 'keyboard'], ['launcher', 'button'], ['chat', 'keyboard'], ['chat', 'button'],
  ] as const)('sends a saved managed model while its catalogue is empty in %s via %s', async (mode, method) => {
    const onSend = renderInput({
      mode, runtime: 'codex', usesExternalRuntimeControls: false,
      provider: { ...MANAGED_CODEX_PROVIDER, runtimeReady: true },
      selectedModel: 'saved-codex-model',
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'send with the saved model' } });
    expect(screen.getAllByRole('button').at(-1)).not.toBeDisabled();
    if (method === 'keyboard') fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    else fireEvent.click(screen.getAllByRole('button').at(-1)!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });

  it('requires a concrete model for a new managed selection even when the provider is ready', () => {
    const onSend = renderInput({
      runtime: 'codex', usesExternalRuntimeControls: false, providerAvailable: true,
      provider: { ...MANAGED_CODEX_PROVIDER, runtimeReady: true },
    });
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'keep this draft until a model is chosen' } });
    expect(screen.getAllByRole('button').at(-1)).toBeDisabled();
    fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('keep this draft until a model is chosen');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    workspaceMocks.modelCatalogStatus = 'ready';
    workspaceMocks.discovery.mockResolvedValue({ items: [], complete: true, networkStatus: 'connecting', authGeneration: 0, principalId: null, networkId: null });
    workspaceMocks.service.searchFilesPage.mockResolvedValue({ items: [], complete: true, hasMore: false, scanLimitReached: false, nextCursor: null });
    workspaceMocks.service.importBase64Files.mockResolvedValue({
      success: true,
      files: ['agenteam_files/pasted.txt'],
    });
    workspaceMocks.service.copyPaths.mockResolvedValue({
      success: true,
      copiedFiles: [{ targetPath: 'agenteam_files/report.pdf' }],
    });
    workspaceMocks.service.addGitignore.mockResolvedValue({ success: true });
    workspaceMocks.service.searchFiles.mockResolvedValue([]);
    workspaceMocks.service.listSlashCommands.mockResolvedValue([]);
    pickerMocks.fetchUnifiedPlugins.mockResolvedValue({
      success: true,
      plugins: [
        unifiedMcpPlugin({ id: 'mcp:playwright', name: 'Playwright', description: 'Browser automation' }),
        unifiedMcpPlugin({ id: 'mcp:search', name: 'Search', needsConfig: true }),
        unifiedMcpPlugin({ id: `mcp:${MANAGED_BROWSER_MCP_ID}`, name: 'Managed Browser' }),
      ],
    });
  });

  it('shows a catalogue error and offers reload without discarding the selected model or draft', async () => {
    await i18n.changeLanguage('zh-CN');
    workspaceMocks.modelCatalogStatus = 'error';
    const provider = { ...MANAGED_CODEX_PROVIDER, runtimeReady: true };
    const refresh = vi.fn();
    renderInput({ runtime: 'codex', usesExternalRuntimeControls: false, provider,
      providers: [provider], selectedModel: 'saved-model', onRefreshProviders: refresh });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my draft' } });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('模型列表加载失败');
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('my draft');
    expect(screen.getByTitle('切换模型')).toHaveTextContent('saved-model');
  });

  it('defers mention filtering during IME composition and applies it on compositionEnd', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      { id: 'agent-0', agentDir: '/ws', title: 'agent0', createdAt: '2026-04-01T00:00:00.000Z', lastActiveAt: '2026-04-01T00:00:00.000Z', runtime: 'builtin' },
      { id: 'agent-file', agentDir: '/ws', title: '文件整理助手', createdAt: '2026-04-01T00:00:00.000Z', lastActiveAt: '2026-04-01T00:01:00.000Z', runtime: 'builtin' },
    ]);
    try {
      renderInput({ workspacePath: '/ws' });
      const textbox = screen.getByRole('textbox');
      fireEvent.change(textbox, { target: { value: '@', selectionStart: 1 } });
      fireEvent.change(textbox, { target: { value: '@a', selectionStart: 2 } });
      await screen.findByText((_, node) => node?.textContent === 'agent0');
      fireEvent.compositionStart(textbox);
      fireEvent.change(textbox, { target: { value: '@wen', selectionStart: 4 } });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
      expect(screen.getByText((_, node) => node?.textContent === 'agent0')).toBeInTheDocument();
      expect(screen.queryByText('没有匹配结果')).not.toBeInTheDocument();
      fireEvent.change(textbox, { target: { value: '@文件', selectionStart: 3 } });
      fireEvent.compositionEnd(textbox);
      await screen.findByText((_, node) => node?.textContent === '文件整理助手');
      expect(workspaceMocks.discovery).not.toHaveBeenCalledWith('cmd_agent_discovery', expect.anything());
      expect(workspaceMocks.service.searchFilesPage).not.toHaveBeenCalled();
    } finally {
      sessionsSpy.mockRestore();
    }
  });

  it('keeps the next draft typed while an admission response is pending', async () => {
    const admission = deferred<boolean>();
    const onSend = vi.fn(() => admission.promise);
    renderInput({ value: 'first query', onSend });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('first query', undefined, undefined, undefined, expect.any(Function));
    fireEvent.change(input, { target: { value: 'next query' } });
    await act(async () => admission.resolve(true));
    expect(input.value).toBe('next query');
  });

  it.each(['keyboard', 'button'] as const)('clears the handed-off draft before admission via %s, only once', async trigger => {
    const admission = deferred<boolean>();
    const onSend: SimpleChatInputProps['onSend'] = (_text, _images, _mode, _context, onSubmitted) => {
      onSubmitted?.();
      return admission.promise;
    };
    const text = Array.from({ length: 20 }, (_, index) => `Paragraph ${index}: a query with distinct details for item ${index}.`).join('\n');
    renderInput({ value: text, onSend });
    const input = screen.getByRole('textbox');
    if (trigger === 'keyboard') fireEvent.keyDown(input, { key: 'Enter' });
    else fireEvent.click(screen.getByTitle(/发送/));
    expect(input).toHaveValue('');
    // Even identical text belongs to the next draft after local handoff.
    fireEvent.change(input, { target: { value: text } });
    await act(async () => admission.resolve(true));
    expect(input).toHaveValue(text);
  });

  it('hands off images and typed context together and keeps the next draft on rejection', async () => {
    const admission = deferred<boolean>();
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn<SimpleChatInputProps['onSend']>((_text, _images, _mode, _context, onSubmitted) => {
      onSubmitted?.();
      return admission.promise;
    });
    renderInput({ ref, onSend });
    const image = { id: 'submitted-image', preview: 'data:image/png;base64,aW1hZ2U=', file: new File(['image'], 'first.png', { type: 'image/png' }) };
    const primaryContext = { kind: 'task-discussion' as const, input: { candidatesDir: '/data/candidates', workspaceId: 'ws', workspacePath: '/ws', visibleUserMessage: 'query' } };
    act(() => {
      ref.current!.setValue('query', { primaryContext, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT });
      ref.current!.setImages([image]);
    });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(ref.current!.getCurrentValue()).toBe('');
    expect(ref.current!.getImages()).toEqual([]);
    expect(ref.current!.getQueryContext()).toMatchObject({ primaryContext: undefined, requiredSystemSkill: undefined });
    expect(onSend.mock.calls[0].slice(0, 4)).toEqual(['query', [image], undefined, { agentMentions: [], primaryContext, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT }]);
    const nextImage = { ...image, id: 'next-image' };
    act(() => {
      ref.current!.setValue('next query', { primaryContext });
      ref.current!.setImages([nextImage]);
    });
    await act(async () => admission.resolve(false));
    expect(ref.current!.getCurrentValue()).toBe('next query');
    expect(ref.current!.getImages()).toEqual([nextImage]);
    expect(ref.current!.getQueryContext().primaryContext).toEqual(primaryContext);
  });

  it('restores typed launcher context and retains it on failed admission', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn().mockResolvedValue(false);
    const primaryContext = { kind: 'task-discussion' as const, input: { candidatesDir: '/data/discussion/candidates', workspaceId: 'ws', workspacePath: '/ws', visibleUserMessage: 'query' } };
    const requiredSystemSkill = TASK_ALIGNMENT_SKILL_REQUIREMENT;
    renderInput({ ref, onSend });
    act(() => ref.current!.setValue('query', { primaryContext, requiredSystemSkill }));
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('query', undefined, undefined, { agentMentions: [], primaryContext, requiredSystemSkill }, expect.any(Function)));
    expect(input.value).toBe('query');
    expect(ref.current!.getQueryContext()).toEqual({ agentMentions: [], primaryContext, requiredSystemSkill });
  });

  it('drops restored discussion annotations on conversation change while keeping visible draft text', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    const onSend = vi.fn().mockResolvedValue(false);
    renderInput({ ref, onSend });
    act(() => ref.current!.setValue('query', { primaryContext: { kind: 'task-discussion', input: { candidatesDir: '/old/candidates', workspaceId: 'old', workspacePath: '/old', visibleUserMessage: 'query' } }, requiredSystemSkill: TASK_ALIGNMENT_SKILL_REQUIREMENT }));
    act(() => ref.current!.clearQueryContext());
    expect(ref.current!.getCurrentValue()).toBe('query');
    expect(ref.current!.getQueryContext()).toMatchObject({ primaryContext: undefined, requiredSystemSkill: undefined });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('query', undefined, undefined, undefined, expect.any(Function)));
  });

  it.each(['', '继续', ' 继续', '，继续'])('pads a Chinese mention before %j and sends its bound session', async (tail) => {
    const spy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      { id: 'platform-agent', agentDir: '/ws', title: '平台与生态助理', createdAt: '', lastActiveAt: '' },
    ]);
    try {
      const onSend = vi.fn().mockResolvedValue(false);
      renderInput({ workspacePath: '/ws', onSend });
      const input = screen.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '且@' + tail, selectionStart: 2 } });
      fireEvent.click(await screen.findByText('平台与生态助理'));
      const prefix = '且 @平台与生态助理 ';
      expect(input.value).toBe(prefix + tail.trimStart());
      await waitFor(() => expect(input.selectionStart).toBe(prefix.length));
      expect(screen.getByTestId('chat-input-mention-backdrop').querySelector('[data-session-mention="platform-agent"]')).toBeTruthy();
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend.mock.calls[0]?.[0]).toBe(('且 @Session-id:platform-agent ' + tail.trimStart()).trim()));
    } finally {
      spy.mockRestore();
    }
  });

  it('replaces the exact @ fragment with readable @AgentName + chip, preserves tail/caret, and sends @Session-id token', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      { id: 'session-review', agentDir: '/ws', title: 'Review Agent', createdAt: '2026-04-01T00:00:00.000Z', lastActiveAt: '2026-04-01T00:00:00.000Z', runtime: 'builtin' },
    ]);
    try {
      const onSend = vi.fn().mockResolvedValue(false);
      renderInput({ workspacePath: '/ws', value: 'before  after', onSend });
      const input = screen.getByRole('textbox') as HTMLTextAreaElement;
      input.focus(); input.setSelectionRange(7, 7);
      fireEvent.change(input, { target: { value: 'before @ after', selectionStart: 8 } });
      fireEvent.click(await screen.findByText('Review Agent'));
      await waitFor(() => expect(input.value).toBe('before @Review Agent after'));
      await waitFor(() => expect(input.selectionStart).toBe('before @Review Agent '.length));
      // Chip strip shows the agent icon + readable name
      const chips = screen.getByTestId('chat-input-file-mention-chips');
      const agentChip = chips.querySelector('[data-mention-kind="agent"][data-session-mention="session-review"]');
      expect(agentChip).toBeTruthy();
      expect(agentChip).toHaveTextContent('Review Agent');
      expect(agentChip?.querySelector('svg')).toBeTruthy();

      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      expect(onSend).toHaveBeenLastCalledWith('before @Session-id:session-review after', undefined, undefined, undefined, expect.any(Function));
      expect(input.value).toBe('before @Review Agent after');
      fireEvent.change(input, { target: { value: 'no mention' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
      expect(onSend).toHaveBeenLastCalledWith('no mention', undefined, undefined, undefined, expect.any(Function));
    } finally {
      sessionsSpy.mockRestore();
    }
  });

  it('keeps Runtime selection out of the Chat composer', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({ runtime: 'builtin', mode: 'chat' });

    expect(screen.queryByTitle(/^Runtime:/)).not.toBeInTheDocument();
    expect(screen.getByTitle('切换执行模式')).toBeInTheDocument();
  });

  it('shows native managed model efforts and default, including future values', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'future-tier', description: 'Native future tier' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange });
    fireEvent.click(screen.getByTitle('切换模型'));
    const choices = screen.getByRole('group', { name: '推理强度' });
    expect(within(choices).getByRole('button', { name: /默认.*Low/ })).toBeInTheDocument();
    expect(within(choices).queryByText('Minimal')).not.toBeInTheDocument();
    expect(within(choices).queryByText('Max')).not.toBeInTheDocument();
    fireEvent.click(within(choices).getByText('future-tier'));
    expect(onReasoningEffortChange).toHaveBeenCalledWith('future-tier');
  });

  it.each(['launcher', 'chat'] as const)('shows the %s reasoning column directly inside the three-column picker and selects immediately', async (mode) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep thinking' }] }] } as Provider;
    renderInput({ mode, runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange });
    await user.click(screen.getByTitle('切换模型'));
    const choices = screen.getByRole('group', { name: '推理强度' });
    const option = within(choices).getByRole('button', { name: 'High' });
    expect(option).toHaveAttribute('title', 'Deep thinking');
    const pickerPanel = document.querySelector('[data-model-picker-panel]')!;
    expect(pickerPanel.contains(option)).toBe(true);
    await user.click(option);
    expect(onReasoningEffortChange).toHaveBeenCalledOnce();
    expect(onReasoningEffortChange).toHaveBeenCalledWith('high');
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
  });

  it('closes the three-column picker on Escape or outside click and restores trigger focus', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange: vi.fn() });
    const trigger = screen.getByTitle('切换模型');
    await user.click(trigger);
    const choices = screen.getByRole('group', { name: '推理强度' });
    expect(within(choices).getByText('High')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    expect(screen.getByRole('group', { name: '推理强度' })).toBeVisible();
    await user.click(document.body);
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
  });

  it('keeps long reasoning effort lists scrollable inside the right column', async () => {
    await i18n.changeLanguage('zh-CN');
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', supportedReasoningEfforts: Array.from({ length: 30 }, (_, index) => ({ reasoningEffort: `tier-${index}` })) }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', onReasoningEffortChange: vi.fn() });
    fireEvent.click(screen.getByTitle('切换模型'));
    const choices = screen.getByRole('group', { name: '推理强度' });
    expect(choices).toBeInTheDocument();
    expect(within(choices).getByText('tier-29')).toBeInTheDocument();
  });

  it('does not borrow Global capabilities when a Session catalog is unknown', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const provider = { id: 'codex-sub', name: 'Codex', primaryModel: 'sol', models: [{ model: 'sol', modelName: 'Sol', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'new-only-tier' }] }] } as Provider;
    renderInput({ runtime: 'builtin', provider, providers: [provider], selectedModel: 'sol', reasoningEffort: 'high', managedReasoningModel: null, onReasoningEffortChange });
    // Trigger badge keeps showing the user's current non-default effort without borrowing global tiers.
    expect(screen.getByTitle('切换模型')).toHaveTextContent('High');
    fireEvent.click(screen.getByTitle('切换模型'));
    const choices = screen.getByRole('group', { name: '推理强度' });
    expect(within(choices).queryByText('new-only-tier')).not.toBeInTheDocument();
    expect(within(choices).queryByText('Low')).not.toBeInTheDocument();
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
  });

  it('hides reasoning effort badge and picker column completely for org models with hideReasoningEffort=true', async () => {
    await i18n.changeLanguage('zh-CN');
    const orgProvider = {
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'DeepSeek',
      cloudProvider: '组织',
      type: 'api',
      apiProtocol: 'anthropic',
      primaryModel: 'org-deepseek-r1',
      isBuiltin: false,
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-deepseek-r1',
          modelName: '临床推理大模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      ],
    } as Provider;

    renderInput({
      runtime: 'builtin',
      provider: orgProvider,
      providers: [orgProvider],
      selectedModel: 'org-deepseek-r1',
      reasoningEffort: 'high',
      onReasoningEffortChange: vi.fn(),
    });

    const trigger = screen.getByTitle('切换模型');
    expect(trigger).toHaveTextContent('临床推理大模型');
    expect(trigger).not.toHaveTextContent('High');
    expect(trigger).not.toHaveTextContent('Medium');

    fireEvent.click(trigger);
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    expect(screen.queryByText('High')).not.toBeInTheDocument();
    expect(screen.queryByText('ZenMux')).not.toBeInTheDocument();
    expect(screen.queryByText('OpenRouter')).not.toBeInTheDocument();
  });

  it('restricts org model picker choices to Hub supportedReasoningEfforts allowlist', async () => {
    await i18n.changeLanguage('zh-CN');
    const onReasoningEffortChange = vi.fn();
    const orgProvider = {
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'Anthropic',
      cloudProvider: '组织',
      type: 'api',
      apiProtocol: 'anthropic',
      primaryModel: 'org-claude-sonnet',
      isBuiltin: false,
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-claude-sonnet',
          modelName: '医院临床助手',
          modelSeries: 'claude',
          supportsThinking: true,
          hideReasoningEffort: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
          ],
          defaultReasoningEffort: 'medium',
        },
      ],
    } as Provider;

    renderInput({
      runtime: 'builtin',
      provider: orgProvider,
      providers: [orgProvider],
      selectedModel: 'org-claude-sonnet',
      reasoningEffort: 'medium',
      onReasoningEffortChange,
    });

    fireEvent.click(screen.getByTitle('切换模型'));
    const choices = screen.getByRole('group', { name: '推理强度' });
    expect(within(choices).getByRole('button', { name: /默认.*Medium/ })).toBeInTheDocument();
    expect(within(choices).getByRole('button', { name: 'Low' })).toBeInTheDocument();
    expect(within(choices).getByRole('button', { name: 'Medium' })).toBeInTheDocument();
    expect(within(choices).queryByRole('button', { name: 'High' })).not.toBeInTheDocument();
    expect(within(choices).queryByRole('button', { name: 'Max' })).not.toBeInTheDocument();

    fireEvent.click(within(choices).getByRole('button', { name: 'Low' }));
    expect(onReasoningEffortChange).toHaveBeenCalledWith('low');
  });

  it('hides the right reasoning column for hideReasoningEffort org models even when mixed with regular reasoning-capable models', async () => {
    await i18n.changeLanguage('zh-CN');
    const orgProvider = {
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'DeepSeek',
      cloudProvider: '组织',
      type: 'api',
      apiProtocol: 'anthropic',
      primaryModel: 'org-hidden',
      isBuiltin: false,
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-hidden',
          modelName: '临床推理大模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      ],
    } as Provider;
    const regularProvider = {
      id: 'deepseek',
      name: 'DeepSeek',
      vendor: 'DeepSeek',
      cloudProvider: '模型官方',
      type: 'api',
      apiProtocol: 'anthropic',
      primaryModel: 'deepseek-chat',
      isBuiltin: true,
      config: { baseUrl: 'https://api.deepseek.com/anthropic' },
      models: [
        {
          model: 'deepseek-chat',
          modelName: 'DeepSeek Chat',
          modelSeries: 'deepseek',
        },
      ],
    } as Provider;

    renderInput({
      runtime: 'builtin',
      provider: orgProvider,
      providers: [orgProvider, regularProvider],
      apiKeys: { deepseek: 'sk-test' },
      providerVerifyStatus: { deepseek: { status: 'valid', verifiedAt: '2026-12-25T00:00:00.000Z' } },
      selectedModel: 'org-hidden',
      reasoningEffort: 'high',
      onReasoningEffortChange: vi.fn(),
    });

    fireEvent.click(screen.getByTitle('切换模型'));
    expect(document.querySelector('[data-reasoning-column]')).toBeNull();
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    expect(screen.queryByText(/不可调节/)).not.toBeInTheDocument();

    // Switching provider rail to the regular provider and clicking its model restores the reasoning column.
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek' }));
    fireEvent.click(screen.getByText('DeepSeek Chat'));
    expect(document.querySelector('[data-reasoning-column]')).not.toBeNull();
    expect(screen.getByRole('group', { name: '推理强度' })).toBeInTheDocument();
  });

  it('keeps keyboard and button send disabled while Session restore owns admission', async () => {
    const onSend = renderInput({ sendBlocked: true, providerAvailable: true });
    const textbox = screen.getByRole('textbox');

    fireEvent.change(textbox, { target: { value: 'do not send yet' } });
    fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    const sendButton = screen.getAllByRole('button').at(-1);
    expect(sendButton).toBeDefined();
    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton!);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('uses stable line icons for the four builtin permission modes', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      permissionMode: 'fullAgency',
      onPermissionModeChange: vi.fn(),
    });

    const modeButton = screen.getByTitle('切换执行模式');
    expect(modeButton.querySelector('.app-icon-infinity')).toBeInTheDocument();

    await user.click(modeButton);

    expect(document.querySelector('.app-icon-clipboard-list')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-hand')).toBeInTheDocument();
    expect(document.querySelector('.app-icon-shield-check')).toBeInTheDocument();
    expect(document.querySelectorAll('.app-icon-infinity')).toHaveLength(2);
    expect(screen.queryByText(/⚡|📋|🚀/u)).not.toBeInTheDocument();
  });

  it.each([
    {
      locale: 'zh-CN' as const,
      triggerTitle: '切换执行模式',
      descriptions: [
        '先出方案，确认后再执行',
        '文件直改，终端命令需确认',
        '常规放行，高危操作前询问',
        '全程免审，自主读写与执行',
      ],
    },
    {
      locale: 'en-US' as const,
      triggerTitle: 'Switch execution mode',
      descriptions: [
        'Plan first, then execute',
        'Edit files; confirm commands',
        'Routine pass; ask on high risk',
        'No prompts; read, write, run',
      ],
    },
  ])('renders the four builtin session modes with $locale single-line descriptions and an inverted selected badge', async ({ locale, triggerTitle, descriptions }) => {
    const language = i18n.language;
    try {
      await i18n.changeLanguage(locale);
      const user = userEvent.setup();
      const onPermissionModeChange = vi.fn();
      renderInput({ runtime: 'builtin', permissionMode: 'plan', onPermissionModeChange });

      await user.click(screen.getByTitle(triggerTitle));
      const menu = document.querySelector('.composer-toolbar-menu-enter') as HTMLElement;
      const [defaults, ...rows] = within(menu).getAllByRole('button');
      expect(defaults).toHaveAccessibleName(/默认设置|Default Settings/);
      expect(rows).toHaveLength(4);
      expect(rows.map(row => row.querySelector('.text-xs')?.textContent)).toEqual(descriptions);
      for (const row of rows) {
        expect(row.querySelector('.text-xs')).toHaveClass('truncate', 'whitespace-nowrap');
      }
      expect(rows[0]).toHaveAttribute('aria-current', 'true');
      expect(rows[0].querySelector('[data-permission-mode-icon-tray="selected"]'))
        .toHaveClass('bg-[var(--accent)]', 'text-[var(--on-accent)]');
      expect(rows[1].querySelector('[data-permission-mode-icon-tray="default"]'))
        .toHaveClass('text-[var(--ink-secondary)]');

      await user.click(rows[3]);
      expect(onPermissionModeChange).toHaveBeenCalledWith('fullAgency');
    } finally {
      await act(async () => { await i18n.changeLanguage(language); });
    }
  });

  it.each([
    {
      name: 'Claude Code',
      runtime: 'claude-code' as const,
      modes: CC_PERMISSION_MODES,
      expectedIcons: ['clipboard-list', 'hand', 'shield-check', 'infinity'],
    },
    {
      name: 'Codex',
      runtime: 'codex' as const,
      modes: CODEX_PERMISSION_MODES,
      expectedIcons: ['clipboard-list', 'hand', 'shield-check', 'infinity'],
    },
  ])('maps $name permission boundaries to the shared line icon vocabulary', async ({ runtime, modes, expectedIcons }) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({ runtime, runtimePermissionModes: modes, permissionMode: modes.find(m => !m.hidden)!.value as PermissionMode });

    await user.click(screen.getByTitle('切换执行模式'));

    for (const iconName of expectedIcons) {
      expect(document.querySelector(`.app-icon-${iconName}`)).toBeInTheDocument();
    }
    if (runtime === 'claude-code') {
      expect(screen.queryByText('Manual')).not.toBeInTheDocument();
      expect(screen.queryByText('行动')).not.toBeInTheDocument();
      expect(screen.queryByText('Accept Edits')).not.toBeInTheDocument();
      expect(screen.queryByText('Bypass Permissions')).not.toBeInTheDocument();
      expect(screen.queryByText("Don't Ask")).not.toBeInTheDocument();
      expect(screen.queryByText('拒绝未授权')).not.toBeInTheDocument();
      expect(screen.getAllByText('规划模式')).toHaveLength(2);
      expect(screen.getByText('请求批准')).toBeInTheDocument();
      expect(screen.getByText('智能批准')).toBeInTheDocument();
      expect(screen.getByText('完全自主')).toBeInTheDocument();
    }
  });

  it('cycles Claude Code choices without returning to hidden modes', () => {
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'claude-code', runtimePermissionModes: CC_PERMISSION_MODES, permissionMode: 'bypassPermissions' as PermissionMode, onPermissionModeChange });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).toHaveBeenCalledWith('plan');
  });

  it('keeps the English launcher permission label on one line and exposes its full name', async () => {
    const language = i18n.language;
    await i18n.changeLanguage('en-US');
    try {
      renderInput({ mode: 'launcher', runtime: 'builtin', permissionMode: 'auto' });
      const trigger = screen.getByRole('button', { name: 'Ask' });
      expect(trigger).toHaveAttribute('aria-label', 'Ask');
      expect(trigger).toHaveClass('min-w-0');
      expect(within(trigger).getByText('Ask')).toHaveClass('truncate');

      fireEvent.click(trigger);
      expect(await screen.findByText('Session mode')).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage(language); });
    }
  });

  it.each([
    { runtime: 'builtin' as const, modes: undefined, initial: 'auto', key: 'fullAgency' },
  ])('keeps the $runtime permission key when both menus display 完全自主', async ({ runtime, modes, initial, key }) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime, runtimePermissionModes: modes, permissionMode: initial as PermissionMode, onPermissionModeChange });
    await user.click(screen.getByTitle('切换执行模式'));
    await user.click(screen.getByText('完全自主'));
    expect(onPermissionModeChange).toHaveBeenCalledWith(key);
  });

  it('uses product mode names and the native automatic-review description for managed Codex', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({ runtime: 'builtin', provider: { id: 'codex-sub', name: 'Codex' } as Provider, permissionMode: 'auto' });
    await user.click(screen.getByTitle('切换执行模式'));
    expect(screen.getAllByText('常规放行，高危操作前询问')).toHaveLength(2);
    expect(screen.getByText('规划模式')).toBeInTheDocument();
    expect(screen.getByText('完全自主')).toBeInTheDocument();
  });

  it('shows the four Antigravity choices including plan and sends their own permission values', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      permissionMode: 'default' as PermissionMode, onPermissionModeChange });
    expect(screen.getByTitle('切换执行模式')).toHaveTextContent('请求批准');
    const visibleChoices = ANTIGRAVITY_PERMISSION_MODES.filter(mode => !mode.hidden);
    expect(visibleChoices.map(mode => mode.value)).toEqual([
      'plan',
      'accept-edits',
      'auto',
      'dangerously-skip-permissions',
    ]);
    for (const choice of visibleChoices) {
      await user.click(screen.getByTitle('切换执行模式'));
      expect(screen.queryByText('Default')).not.toBeInTheDocument();
      const desc = screen.getByText(choice.description);
      expect(desc).toBeInTheDocument();
      await user.click(desc.closest('button')!);
      expect(onPermissionModeChange).toHaveBeenLastCalledWith(choice.value);
    }
  });

  it('offers native Codex four unified choices including read-only plan mode', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'codex', runtimePermissionModes: CODEX_PERMISSION_MODES, permissionMode: 'suggest' as PermissionMode, onPermissionModeChange });
    expect(screen.getByTitle('切换执行模式')).toHaveTextContent('规划模式');
    await user.click(screen.getByTitle('切换执行模式'));
    expect(screen.getByText('请求批准')).toBeInTheDocument();
    expect(screen.getByText('完全自主')).toBeInTheDocument();
    expect(screen.queryByText('Suggest')).not.toBeInTheDocument();
    expect(screen.getAllByText('规划模式')).toHaveLength(2);
    await user.click(screen.getByText('智能批准'));
    expect(onPermissionModeChange).toHaveBeenCalledWith('full-auto');
  });

  it.each([
    {
      runtime: 'builtin' as const,
      modes: undefined,
      initial: 'plan',
      locale: 'zh-CN' as const,
      triggerTitle: '切换执行模式',
      expected: [['plan', '规划模式'], ['auto', '请求批准'], ['smartAuto', '智能批准'], ['fullAgency', '完全自主']],
    },
    {
      runtime: 'builtin' as const,
      modes: undefined,
      initial: 'plan',
      locale: 'en-US' as const,
      triggerTitle: 'Switch execution mode',
      expected: [['plan', 'Plan'], ['auto', 'Ask'], ['smartAuto', 'Auto'], ['fullAgency', 'Full Auto']],
    },
    {
      runtime: 'antigravity' as const,
      modes: ANTIGRAVITY_PERMISSION_MODES,
      initial: 'plan',
      locale: 'zh-CN' as const,
      triggerTitle: '切换执行模式',
      expected: [['plan', '规划模式'], ['accept-edits', '请求批准'], ['auto', '智能批准'], ['dangerously-skip-permissions', '完全自主']],
    },
    {
      runtime: 'antigravity' as const,
      modes: ANTIGRAVITY_PERMISSION_MODES,
      initial: 'plan',
      locale: 'en-US' as const,
      triggerTitle: 'Switch execution mode',
      expected: [['plan', 'Plan'], ['accept-edits', 'Ask'], ['auto', 'Auto'], ['dangerously-skip-permissions', 'Full Auto']],
    },
    {
      runtime: 'claude-code' as const,
      modes: CC_PERMISSION_MODES,
      initial: 'plan',
      locale: 'zh-CN' as const,
      triggerTitle: '切换执行模式',
      expected: [['plan', '规划模式'], ['acceptEdits', '请求批准'], ['auto', '智能批准'], ['bypassPermissions', '完全自主']],
    },
    {
      runtime: 'claude-code' as const,
      modes: CC_PERMISSION_MODES,
      initial: 'plan',
      locale: 'en-US' as const,
      triggerTitle: 'Switch execution mode',
      expected: [['plan', 'Plan'], ['acceptEdits', 'Ask'], ['auto', 'Auto'], ['bypassPermissions', 'Full Auto']],
    },
    {
      runtime: 'codex' as const,
      modes: CODEX_PERMISSION_MODES,
      initial: 'suggest',
      locale: 'zh-CN' as const,
      triggerTitle: '切换执行模式',
      expected: [['suggest', '规划模式'], ['auto-edit', '请求批准'], ['full-auto', '智能批准'], ['no-restrictions', '完全自主']],
    },
    {
      runtime: 'codex' as const,
      modes: CODEX_PERMISSION_MODES,
      initial: 'suggest',
      locale: 'en-US' as const,
      triggerTitle: 'Switch execution mode',
      expected: [['suggest', 'Plan'], ['auto-edit', 'Ask'], ['full-auto', 'Auto'], ['no-restrictions', 'Full Auto']],
    },
  ] as const)('unifies visible permission labels in $locale for $runtime while keeping native values', async ({ runtime, modes, initial, locale, triggerTitle, expected }) => {
    const language = i18n.language;
    const user = userEvent.setup();
    try {
      await i18n.changeLanguage(locale);
      const onPermissionModeChange = vi.fn();
      renderInput({
        runtime,
        runtimePermissionModes: modes,
        permissionMode: initial as PermissionMode,
        onPermissionModeChange,
      });
      for (const [value, label] of expected) {
        await user.click(screen.getByTitle(triggerTitle));
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const options = screen.getAllByRole('button', { name: new RegExp(`^${escaped}`) })
          .filter(btn => btn.getAttribute('title') !== triggerTitle);
        expect(options).toHaveLength(1);
        await user.click(options[0]);
        if (value !== initial) {
          expect(onPermissionModeChange).toHaveBeenLastCalledWith(value);
        }
      }
    } finally {
      await act(async () => { await i18n.changeLanguage(language); });
    }
  });

  it.each(['chat', 'launcher'] as const)('keeps the scheduled-task action inside the animated plus menu in %s mode', async (mode) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onCronButtonClick = vi.fn();
    renderInput({ mode, onCronButtonClick });

    expect(screen.queryByRole('button', { name: '定时任务' })).not.toBeInTheDocument();

    await user.click(screen.getByTitle('添加上下文'));

    const cronButton = screen.getByRole('button', { name: '定时任务' });
    expect(cronButton.querySelector('.app-icon-timer')).toBeInTheDocument();
    expect(cronButton.closest('.composer-toolbar-menu-enter')).toBeInTheDocument();

    await user.click(cronButton);

    expect(onCronButtonClick).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: '定时任务' })).not.toBeInTheDocument();
  });

  it.each([
    ['launcher', true],
    ['chat', false],
  ] as const)('offers 新建团队 in the plus menu only on the Launcher (%s mode)', async (mode, expected) => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({ mode });

    await user.click(screen.getByTitle('添加上下文'));

    // The menu is open in both modes; only the team-creation entry differs.
    expect(screen.getByRole('button', { name: '上传文件' })).toBeInTheDocument();
    if (expected) {
      expect(screen.getByRole('button', { name: '新建团队' })).toBeInTheDocument();
    } else {
      expect(screen.queryByRole('button', { name: '新建团队' })).not.toBeInTheDocument();
    }
  });

  it('uses the same upward entry motion for all three left-side toolbar menus', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      permissionMode: 'auto',
      onPermissionModeChange: vi.fn(),
    });

    for (const title of ['添加上下文', '切换执行模式', '使用插件']) {
      await user.click(screen.getByTitle(title));
      expect(document.querySelectorAll('.composer-toolbar-menu-enter')).toHaveLength(1);
    }
  });

  it('opens the 新建团队 panel from the + menu', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onOpenNewProject = vi.fn();
    window.addEventListener('open-new-project', onOpenNewProject);
    try {
      renderInput({ mode: 'launcher' });
      await user.click(screen.getByTitle('添加上下文'));
      expect(screen.getByRole('button', { name: '选文件夹' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '新建团队' }));
      expect(onOpenNewProject).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll('.composer-toolbar-menu-enter')).toHaveLength(0);
    } finally {
      window.removeEventListener('open-new-project', onOpenNewProject);
    }
  });

  it('matches the mention and slash picker elevations to the composer', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    renderInput();

    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    await user.type(textarea, '@');

    const emptySearchHint = await screen.findByRole('listbox', { name: '提及选项' });
    const mentionPicker = emptySearchHint.closest('[style*="box-shadow"]');
    expect(mentionPicker).toHaveStyle({ boxShadow: 'var(--shadow-md)' });

    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    try {
      await user.clear(textarea);
      await user.type(textarea, '/');

      const slashCommand = await screen.findByText('/compact');
      const slashPicker = slashCommand.closest('[style*="box-shadow"]');
      expect(slashPicker).toHaveStyle({ boxShadow: 'var(--shadow-md)' });
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('keeps product and workspace actions while hiding SDK system commands', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        showBuiltinSdkSlashCommands: false,
        onSlashAction: vi.fn(),
        workspaceSlashCommands: [
          {
            name: 'ship-it',
            description: 'Workspace command',
            source: 'custom',
          },
          {
            name: 'project-notes',
            description: 'Project Skill',
            source: 'skill',
            scope: 'project',
          },
        ],
      });

      const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
      await user.type(textarea, '/');

      expect(await screen.findByText('/goal')).toBeInTheDocument();
      expect(screen.getByText('/ship-it')).toBeInTheDocument();
      expect(screen.getByText('/project-notes')).toBeInTheDocument();
      expect(screen.getByText('skill')).toBeInTheDocument();
      expect(screen.queryByText('plugin')).not.toBeInTheDocument();
      expect(screen.queryByText('/compact')).not.toBeInTheDocument();
      expect(screen.queryByText('/context')).not.toBeInTheDocument();
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('filters runtime-blind Launcher scan results for non-builtin execution', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    workspaceMocks.service.listSlashCommands.mockResolvedValue({
      success: true,
      commands: [
        { name: 'compact', description: 'SDK compact', source: 'builtin' },
        { name: 'context', description: 'SDK context', source: 'builtin' },
        { name: 'ship-it', description: 'Workspace command', source: 'custom' },
        { name: 'project-notes', description: 'Project Skill', source: 'skill', scope: 'project' },
      ],
      globalSkillFolderNames: [],
    });
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        mode: 'launcher',
        workspacePath: '/tmp/workspace',
        showBuiltinSdkSlashCommands: false,
        onSlashAction: vi.fn(),
        sdkSlashCommands: [{
          name: 'plugin:review',
          description: 'Builtin SDK plugin command',
          source: 'sdk',
        }],
      });

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '/');

      expect(await screen.findByText('/goal')).toBeInTheDocument();
      expect(screen.getByText('/ship-it')).toBeInTheDocument();
      expect(screen.getByText('/project-notes')).toBeInTheDocument();
      expect(screen.queryByText('/compact')).not.toBeInTheDocument();
      expect(screen.queryByText('/context')).not.toBeInTheDocument();
      expect(screen.queryByText('/plugin:review')).not.toBeInTheDocument();
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('shows a Command display name but inserts its stable invocation name', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        workspaceSlashCommands: [{
          name: '中文 总结',
          invocationName: '中文-总结',
          description: '总结当前工作',
          source: 'custom',
        }],
        showBuiltinSdkSlashCommands: false,
      });

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, '/');
      await user.click(await screen.findByText('/中文 总结'));

      expect(textarea).toHaveValue('/中文-总结 ');
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('does not let an older Launcher scan overwrite a newer invalidation result', async () => {
    vi.useFakeTimers();
    const older = deferred<unknown>();
    const newer = deferred<unknown>();
    workspaceMocks.service.listSlashCommands
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      renderInput({
        mode: 'launcher',
        workspacePath: '/tmp/workspace',
        showBuiltinSdkSlashCommands: false,
      });
      act(() => {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
        vi.advanceTimersByTime(100);
      });

      newer.resolve({
        success: true,
        commands: [{
          name: '新 展示名',
          invocationName: '新-指令',
          description: '',
          source: 'custom',
        }],
        globalSkillFolderNames: [],
      });
      await act(async () => { await newer.promise; });

      older.resolve({
        success: true,
        commands: [{ name: '旧展示名', invocationName: '旧-指令', description: '', source: 'custom' }],
        globalSkillFolderNames: [],
      });
      await act(async () => { await older.promise; });

      fireEvent.change(screen.getByRole('textbox'), { target: { value: '/' } });
      expect(screen.getByText('/新 展示名')).toBeInTheDocument();
      expect(screen.queryByText('/旧展示名')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('dispatches the Managed Codex compact command as a client action', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onSlashAction = vi.fn();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });

    try {
      const onSend = renderInput({
        showBuiltinSdkSlashCommands: false,
        onSlashAction,
        clientActionSlashCommands: [{
          name: 'compact',
          description: 'Compact',
          source: 'client',
        }],
      });
      const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
      await user.type(textarea, '/');
      await user.click(await screen.findByText('/compact'));

      expect(onSlashAction).toHaveBeenCalledWith('compact');
      expect(onSend).not.toHaveBeenCalled();
      expect(textarea).toHaveValue('');
    } finally {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('sends text from the Chat input surface', async () => {
    const user = userEvent.setup();
    const onSend = renderInput();

    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    await user.type(textarea, 'chat hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('chat hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('renders unified MCP rows and hides runtime-discovered tool names', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtimeMcpTools: [
        'mcp__playwright__browser_click',
        'mcp__playwright__browser_navigate',
        'mcp__tavily-search__search',
      ],
      mcpServers: [
        { id: 'playwright', name: 'Playwright', description: 'Browser automation' },
      ],
    });

    const toolsButton = screen.getByTitle('Use plugins');
    expect(toolsButton).toHaveTextContent(/^Plugins$/);
    await user.click(toolsButton);

    expect(await screen.findByText('Playwright')).toBeInTheDocument();
    expect(screen.getByText('Search')).toBeInTheDocument();
    expect(screen.getByText('Managed Browser')).toBeInTheDocument();
    expect(screen.queryByText('browser_click')).not.toBeInTheDocument();
  });

  it('surfaces needs-config state from the unified plugin registry', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      runtimeMcpTools: ['mcp__playwright__browser_click'],
      mcpServers: [
        { id: 'playwright', name: 'Playwright', description: 'Browser automation' },
        { id: 'search', name: 'Search' },
      ],
      globalMcpEnabled: ['playwright', 'search'],
      workspaceMcpEnabled: ['playwright', 'search'],
    });

    await user.click(screen.getByTitle('Use plugins'));
    expect(await screen.findByText('Search')).toBeInTheDocument();
    const searchRow = document.querySelector('[data-plugin-row="mcp:search"]') as HTMLElement;
    expect(within(searchRow).getByText('Setup needed')).toBeVisible();
    expect(screen.queryByText('39 tools ready')).not.toBeInTheDocument();
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
  });

  it('renders editable MCP rows without healthy child-tool cardinality', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      runtimeMcpTools: ['mcp__playwright__browser_click'],
      mcpServers: [
        { id: 'playwright', name: 'Playwright', description: 'Browser automation' },
        { id: 'search', name: 'Search' },
      ],
      globalMcpEnabled: ['playwright', 'search'],
      workspaceMcpEnabled: ['playwright', 'search'],
    });

    await user.click(screen.getByTitle('Use plugins'));
    const playwrightRow = (await screen.findByText('Playwright')).closest('[data-plugin-row]') as HTMLElement;
    expect(within(playwrightRow).getByRole('switch')).toBeEnabled();
    expect(screen.queryByText('39 tools ready')).not.toBeInTheDocument();
  });

  it('keeps MCP management out of per-row actions', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({
      runtime: 'builtin',
      mcpServers: [
        { id: MANAGED_BROWSER_MCP_ID, name: 'Managed Browser' },
        { id: 'playwright', name: 'Playwright' },
      ],
      globalMcpEnabled: [MANAGED_BROWSER_MCP_ID, 'playwright'],
      workspaceMcpEnabled: [MANAGED_BROWSER_MCP_ID],
    });

    await user.click(screen.getByTitle('Use plugins'));
    expect(await screen.findByText('Managed Browser')).toBeInTheDocument();
    const panel = document.querySelector('[data-plugin-picker-panel]') as HTMLElement;
    expect(panel.querySelectorAll('button[title="Settings"]')).toHaveLength(0);
  });

  it('shows Goal and scheduled Task state independently', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      cronTask: {
        status: 'running',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
        executionCount: 2,
        runMode: 'single_session',
      },
      sessionGoal: {
        id: 'goal-1',
        workspacePath: '/tmp/workspace',
        sessionId: 'session-1',
        objective: 'Ship the architecture closure',
        status: 'active',
        endConditions: { aiCanExit: true },
        notifyEnabled: true,
        permissionMode: '',
        turnCount: 1,
        createdAt: '2026-07-10T10:00:00.000Z',
        updatedAt: '2026-07-10T10:00:00.000Z',
        totalDurationMs: 0,
        totalTokens: 0,
        revision: 1,
        controlRevision: 1,
        isExecuting: false,
      },
      onCronStop: vi.fn(),
      onGoalCancel: vi.fn(),
    });

    expect(screen.getByText('Round 1 · Ship the architecture closure')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel goal' })).toBeInTheDocument();
    expect(screen.getByText('Scheduled task running')).toBeInTheDocument();
  });

  it('keeps a Goal draft independent from an active scheduled task', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      cronTask: {
        status: 'running',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
        executionCount: 2,
        runMode: 'single_session',
      },
      goalDraftActive: true,
      onCronStop: vi.fn(),
      onGoalDraftCancel: vi.fn(),
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.getByTitle('Exit Goal Mode')).toBeInTheDocument();
    expect(screen.queryByText(/Run every 0 minutes/)).not.toBeInTheDocument();
    expect(screen.getByText('Scheduled task running')).toBeInTheDocument();
  });

  it('projects a Launcher-staged Goal through Goal chrome instead of Cron schedule text', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      mode: 'launcher',
      cronModeEnabled: true,
      cronConfig: {
        taskKind: 'goal',
        intervalMinutes: 0,
        schedule: { kind: 'loop' },
      },
      onCronSettings: vi.fn(),
      onCronCancel: vi.fn(),
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.getByTitle('Exit Goal Mode')).toBeInTheDocument();
    expect(screen.queryByText('Legacy loop')).not.toBeInTheDocument();
  });

  it('gives a Goal draft sole ownership of the composer draft bar', async () => {
    await i18n.changeLanguage('en-US');
    renderInput({
      goalDraftActive: true,
      cronModeEnabled: true,
      cronConfig: {
        taskKind: 'cron',
        intervalMinutes: 30,
        schedule: { kind: 'every', minutes: 30 },
      },
    });

    expect(screen.getByText('Goal Mode')).toBeInTheDocument();
    expect(screen.queryByText('Run every 30 minutes')).not.toBeInTheDocument();
  });

  it('honors parent provider availability for subscription sessions with local account evidence', async () => {
    const user = userEvent.setup();
    const subscriptionProvider = {
      id: 'anthropic-sub',
      name: 'Anthropic',
      vendor: 'Anthropic',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'claude-sonnet-4-6',
      isBuiltin: true,
      config: {},
      models: [{ model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' }],
    } as Provider;
    const onSend = renderInput({
      runtime: 'builtin',
      provider: subscriptionProvider,
      providers: [subscriptionProvider],
      providerAvailable: true,
      availableProviderIds: ['anthropic-sub'],
      selectedModel: 'claude-sonnet-4-6',
      providerVerifyStatus: {
        'anthropic-sub': {
          status: 'invalid',
          accountEmail: 'user@example.com',
          verifiedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });

    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    await user.type(textarea, 'subscription hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('subscription hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('uses subscription provider names verbatim in the model menu', async () => {
    const user = userEvent.setup();
    const subscriptionProvider = {
      id: 'anthropic-sub',
      name: 'Anthropic (订阅)',
      vendor: 'Anthropic',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'claude-sonnet-4-6',
      isBuiltin: true,
      config: {},
      models: [{ model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' }],
    } as Provider;

    renderInput({
      runtime: 'builtin',
      provider: subscriptionProvider,
      providers: [subscriptionProvider],
      providerAvailable: true,
      providerVerifyStatus: { 'anthropic-sub': { status: 'valid', verifiedAt: new Date().toISOString() } },
      availableProviderIds: ['anthropic-sub'],
      selectedModel: 'claude-sonnet-4-6',
    });

    await user.click(screen.getByTitle('切换模型'));

    expect(await screen.findByText('Anthropic (订阅)')).toBeInTheDocument();
    expect(screen.queryByText('Anthropic (订阅) (订阅)')).not.toBeInTheDocument();
  });

  it('emits provider-scoped builtin model selections from the model menu', async () => {
    const user = userEvent.setup();
    const onBuiltinModelSelect = vi.fn();
    const onModelChange = vi.fn();
    const providers = [
      {
        id: 'provider-a',
        name: 'Provider A',
        vendor: 'A',
        cloudProvider: '模型官方',
        type: 'api',
        primaryModel: 'deepseek-v4-pro',
        isBuiltin: false,
        config: { baseUrl: 'https://a.example.com' },
        models: [{ model: 'deepseek-v4-pro', modelName: 'A Pro' }],
      },
      {
        id: 'provider-b',
        name: 'Provider B',
        vendor: 'B',
        cloudProvider: '模型官方',
        type: 'api',
        primaryModel: 'deepseek-v4-pro',
        isBuiltin: false,
        config: { baseUrl: 'https://b.example.com' },
        models: [{ model: 'deepseek-v4-pro', modelName: 'B Pro' }],
      },
    ] as Provider[];

    renderInput({
      runtime: 'builtin',
      provider: providers[0],
      providers,
      selectedModel: 'deepseek-v4-pro',
      apiKeys: { 'provider-a': 'key-a', 'provider-b': 'key-b' },
      onBuiltinModelSelect,
      onModelChange,
    });

    await user.click(screen.getByTitle('切换模型'));
    await user.click(await screen.findByRole('button', { name: 'Provider B' }));
    await user.click(await screen.findByText('B Pro'));

    expect(onBuiltinModelSelect).toHaveBeenCalledWith({
      providerId: 'provider-b',
      model: 'deepseek-v4-pro',
    });
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it('centers the selected model inside the menu scroll container when opened', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'provider-a',
      name: 'Provider A',
      vendor: 'A',
      cloudProvider: '模型官方',
      type: 'api',
      primaryModel: 'model-0',
      isBuiltin: false,
      config: { baseUrl: 'https://a.example.com' },
      models: Array.from({ length: 12 }, (_, index) => ({
        model: `model-${index}`,
        modelName: `Model ${index}`,
      })),
    } as Provider;
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-model-list') ? 100 : 0;
    });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-model-list') ? 500 : 0;
    });
    const offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-selected-model-row') ? 20 : 0;
    });
    const offsetTop = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-selected-model-row') ? 300 : 0;
    });

    try {
      renderInput({
        runtime: 'builtin',
        provider,
        providers: [provider],
        selectedModel: 'model-9',
        apiKeys: { 'provider-a': 'key-a' },
      });

      await user.click(screen.getByTitle('切换模型'));

      await screen.findByText('Provider A');
      const list = document.querySelector('[data-model-list]');
      expect(list).not.toBeNull();
      expect(list).toHaveProperty('scrollTop', 260);
    } finally {
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
      offsetHeight.mockRestore();
      offsetTop.mockRestore();
    }
  });

  it('opens Model Providers from the builtin AgentSDK model menu', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'codex-sub', runtimeReady: true,
      name: 'Codex (订阅)',
      vendor: 'OpenAI',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'gpt-5.6-sol',
      isBuiltin: true,
      config: {},
      models: [{ model: 'gpt-5.6-sol', modelName: 'GPT-5.6-Sol' }],
    } as Provider;
    const openSettings = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettings);

    try {
      renderInput({
        runtime: 'builtin',
        provider,
        providers: [provider],
        providerAvailable: true,
        availableProviderIds: ['codex-sub'],
        selectedModel: 'gpt-5.6-sol',
      });

      await user.click(screen.getByTitle('切换模型'));
      await user.click(screen.getByRole('button', { name: '管理自定义模型服务' }));

      expect(openSettings).toHaveBeenCalledTimes(1);
      expect((openSettings.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ section: 'providers' });
      expect(screen.queryByRole('button', { name: '管理自定义模型服务' })).not.toBeInTheDocument();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettings);
    }
  });

  it.each(['antigravity', 'codex'] as const)('opens the %s catalog without fetching and shows progress only while there are no models', async runtime => {
    await i18n.changeLanguage('zh-CN');
    const refresh = vi.fn();
    const input = (models: { value: string; displayName: string }[], loading = false) => (
      <ToastProvider><ImagePreviewProvider>
        <SimpleChatInput runtime={runtime} isLoading={false} onSend={vi.fn()} runtimeModels={models} runtimeModelsLoading={loading} onRefreshProviders={refresh} />
      </ImagePreviewProvider></ToastProvider>
    );
    const view = render(input([], true));
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('正在加载模型列表');
    view.rerender(input([{ value: 'cli-native', displayName: 'Native model' }]));
    expect(screen.queryByText('正在加载模型列表…')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Native model' })).toBeVisible());
    fireEvent.click(screen.getByTitle('切换模型'));
    fireEvent.click(screen.getByTitle('切换模型'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Native model' })).toBeVisible());
    expect(refresh).not.toHaveBeenCalled();
    view.rerender(input([{ value: 'cli-native', displayName: 'Native model' }], true));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Native model' })).toBeEnabled();
    view.rerender(input([{ value: 'new-model', displayName: 'Updated model' }]));
    expect(screen.getByRole('button', { name: 'Updated model' })).toBeVisible();
    view.rerender(input([]));
    expect(screen.getByText('暂未发现可用模型。')).toBeVisible();
  });

  it('uses the actual Antigravity command instead of a colliding project command', async () => {
    await i18n.changeLanguage('zh-CN');
    const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    try {
      renderInput({ runtime: 'antigravity', workspacePath: '/workspace',
        workspaceSlashCommands: [
          { name: 'inspect', description: 'Project description', source: 'custom' },
          { name: 'project-only', description: 'Not an Antigravity command', source: 'custom' },
        ],
        sdkSlashCommands: [{ name: 'inspect', description: 'Native description', argumentHint: '<path>', source: 'sdk' }],
      });
      const textbox = screen.getByRole('textbox');
      fireEvent.change(textbox, { target: { value: '/', selectionStart: 1 } });
      expect(await screen.findByText('Native description · <path>')).toBeVisible();
      expect(screen.queryByText('Project description')).not.toBeInTheDocument();
      expect(screen.queryByText('/project-only')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('/inspect'));
      expect(textbox).toHaveValue('/inspect ');
    } finally {
      if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('keeps the Antigravity image and text draft when the session rejects image input', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSend = renderInput({ runtime: 'antigravity', runtimeSupportsImageInput: false });
    const textbox = screen.getByRole('textbox');
    fireEvent.paste(textbox, { clipboardData: {
      items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
    } });
    await screen.findByRole('button', { name: 'clip.png' });
    fireEvent.change(textbox, { target: { value: 'Inspect this image' } });
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(textbox).toHaveValue('Inspect this image');
    expect(screen.getByRole('button', { name: 'clip.png' })).toBeVisible();
    expect(screen.getByText(/当前运行环境不接收图片/)).toBeInTheDocument();
  });

  it('preserves the Antigravity draft and selected model while retrying discovery', async () => {
    await i18n.changeLanguage('zh-CN');
    const retry = vi.fn();
    renderInput({ runtime: 'antigravity', selectedModel: 'saved-model', runtimeModels: [], runtimeModelsError: true, onRuntimeModelsRetry: retry });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'my draft' } });
    fireEvent.click(screen.getByTitle('切换模型'));
    expect(screen.getByRole('status')).toHaveTextContent('模型列表加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByTitle('切换模型')).toHaveTextContent('saved-model');
    expect(screen.getByRole('textbox')).toHaveValue('my draft');
  });

  it('cycles Antigravity permissions only from the focused composer and warns on full access', async () => {
    await i18n.changeLanguage('zh-CN');
    const onPermissionModeChange = vi.fn();
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      permissionMode: 'auto', onPermissionModeChange });
    fireEvent.keyDown(screen.getByTitle('切换执行模式'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Tab', shiftKey: true });
    expect(onPermissionModeChange).toHaveBeenCalledWith('dangerously-skip-permissions');
    expect(screen.getByText(/完全自主允许 Antigravity/)).toBeInTheDocument();
  });

  it('does not show the custom model service row for user-managed CLI runtimes', async () => {
    const user = userEvent.setup();
    renderInput({
      runtime: 'codex',
      runtimeModels: [{ value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', isDefault: true }],
    });

    await user.click(screen.getByTitle('切换模型'));

    expect(screen.queryByRole('button', { name: '管理自定义模型服务' })).not.toBeInTheDocument();
  });

  it('sends text from the Launcher input surface', async () => {
    const user = userEvent.setup();
    const onSend = renderInput({ mode: 'launcher' });

    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    await user.type(textarea, 'launcher hello');
    await user.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledWith('launcher hello', undefined, undefined, undefined, expect.any(Function));
  });

  it('renders launcher input chrome in English when the UI language is English', async () => {
    await i18n.changeLanguage('en-US');
    const user = userEvent.setup();
    renderInput({ mode: 'launcher', providerAvailable: true });

    expect(screen.getByPlaceholderText('Dispatch a task, use @ to specify an agent')).toBeInTheDocument();
    expect(screen.getByTitle('Add context')).toBeInTheDocument();
    expect(screen.getByTitle('Switch execution mode')).toBeInTheDocument();
    expect(screen.getByTitle('Switch model')).toBeInTheDocument();
    expect(screen.getByTitle('Send (Enter)')).toBeInTheDocument();

    await user.click(screen.getByTitle('Add context'));
    expect(screen.queryByText('Reference file')).not.toBeInTheDocument();
    expect(screen.getByText('Choose folder')).toBeInTheDocument();
    expect(screen.getByText('Use skill')).toBeInTheDocument();
    expect(screen.getByText('Upload file')).toBeInTheDocument();

    await user.click(screen.getByTitle('Switch execution mode'));
    expect(screen.getByText('Session mode')).toBeInTheDocument();
    expect(screen.getAllByText('Ask').length).toBeGreaterThan(0);
    expect(screen.getByText('Edit files; confirm commands')).toBeInTheDocument();
  });

  it('accepts pasted image attachments without routing through workspace file IO for external runtimes', async () => {
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const image = new File(['png'], 'clip.png', { type: 'image/png' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => image,
          },
        ],
      },
    });

    await waitFor(() => expect(screen.getByAltText('attachment')).toBeInTheDocument());
    expect(workspaceMocks.service.importBase64Files).not.toHaveBeenCalled();
    expect(workspaceMocks.service.copyPaths).not.toHaveBeenCalled();
    expect(workspaceMocks.service.prepareUserImageAttachments).not.toHaveBeenCalled();
  });

  it('opens the image preview with a single click on a pasted attachment', async () => {
    const user = userEvent.setup();
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const image = new File(['png'], 'clip.png', { type: 'image/png' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => image,
          },
        ],
      },
    });

    const thumbnail = await screen.findByRole('button', { name: 'clip.png' });
    await user.click(thumbnail);

    expect(await screen.findByAltText('clip.png')).toBeInTheDocument();
  });

  it('accepts up to eight pasted image attachments', async () => {
    renderInput({ mode: 'launcher' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const images = Array.from(
      { length: 9 },
      (_, index) => new File(['png'], `clip-${index + 1}.png`, { type: 'image/png' }),
    );

    fireEvent.paste(textarea, {
      clipboardData: {
        items: images.map((image) => ({
          kind: 'file',
          getAsFile: () => image,
        })),
      },
    });

    await waitFor(() => expect(screen.getAllByAltText('attachment')).toHaveLength(8));
    expect(screen.queryByRole('button', { name: 'clip-9.png' })).not.toBeInTheDocument();
  });

  it('pastes non-image attachments as workspace file references', async () => {
    renderInput({ mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => file,
          },
        ],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@agenteam_files/pasted.txt '));
    expect(workspaceMocks.service.importBase64Files).toHaveBeenCalledWith({
      files: [{ name: 'pasted.txt', content: expect.any(String) }],
      targetDir: 'agenteam_files',
    });
    // The uploaded reference must not strand the caret outside the composer.
    const input = textarea as HTMLTextAreaElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.selectionStart).toBe(input.value.length);
    expect(input.selectionEnd).toBe(input.value.length);
  });

  it('keeps clipboard text when a paste also carries files', async () => {
    renderInput({ mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });
    const getData = vi.fn((kind: string) => (kind === 'text/plain' ? 'pasted body' : ''));

    // Word/Excel/WeChat put a file flavor on the clipboard next to the text.
    // Cancelling the default paste there silently dropped the whole body.
    const notCancelled = fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
        getData,
      },
    });

    expect(notCancelled).toBe(true);
    expect(getData).toHaveBeenCalledWith('text/plain');
    await waitFor(() => expect(workspaceMocks.service.importBase64Files).toHaveBeenCalledTimes(1));
  });

  it('cancels the default paste for a file-only clipboard', () => {
    renderInput({ mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });

    // Screenshots and copied files carry no text flavor; the browser's default
    // insertion (filename/URL strings) must be suppressed.
    const notCancelled = fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => file }],
        getData: () => '',
      },
    });

    expect(notCancelled).toBe(false);
  });

  it('warns when a text-only model converts an image without ready image understanding', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      officialToolNeedsConfig: { 'image-understanding': true },
    });
    const textarea = screen.getByRole('textbox');

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@agenteam_files/pasted.txt '));
    expect(screen.getByText(/图片理解未就绪/)).toHaveTextContent(
      '当前模型不支持图片，图片已作为项目文件添加；图片理解未就绪，Agent 可能无法读取。请启用并配置图片理解，或切换支持图片的模型。',
    );
  });

  it('stays silent when a text-only model converts an image with ready image understanding', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      globalOfficialToolEnabled: ['image-understanding'],
      workspaceOfficialToolEnabled: ['image-understanding'],
      officialToolNeedsConfig: { 'image-understanding': false },
    });
    const textarea = screen.getByRole('textbox');

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });

    await waitFor(() => expect(textarea).toHaveValue('@agenteam_files/pasted.txt '));
    expect(screen.queryByText(/当前模型不支持图片/)).not.toBeInTheDocument();
  });

  it('uses the same not-ready warning for a native image path fallback', async () => {
    await i18n.changeLanguage('zh-CN');
    const ref = createRef<SimpleChatInputHandle>();
    workspaceMocks.service.copyPaths.mockResolvedValueOnce({
      success: true,
      copiedFiles: [{ targetPath: 'agenteam_files/screenshot.png' }],
    });
    renderInput({
      ref,
      runtime: 'builtin',
      provider: textOnlyImageFallbackProvider,
      selectedModel: 'mimo-v2.5-pro',
      workspacePath: '/workspace',
      officialTools: OFFICIAL_TOOLS,
      officialToolNeedsConfig: { 'image-understanding': true },
    });

    await act(async () => {
      const processDroppedFilePaths = ref.current?.processDroppedFilePaths;
      if (!processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
      await processDroppedFilePaths(['/tmp/screenshot.png']);
    });

    expect(screen.getByRole('textbox')).toHaveValue('@agenteam_files/screenshot.png ');
    expect(screen.getByText(/图片理解未就绪/)).toBeInTheDocument();
  });

  it('warns on send after an attached image is switched to a text-only model', async () => {
    await i18n.changeLanguage('zh-CN');
    const onSend = vi.fn();
    const provider = {
      ...textOnlyImageFallbackProvider,
      primaryModel: 'mimo-v2.5',
      models: [
        { model: 'mimo-v2.5', modelName: 'MiMo V2.5', inputModalities: ['text', 'image'] },
        ...textOnlyImageFallbackProvider.models,
      ],
    } as Provider;
    const tree = (selectedModel: string) => (
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            runtime="builtin"
            isLoading={false}
            onSend={onSend}
            provider={provider}
            providerAvailable
            selectedModel={selectedModel}
            officialTools={OFFICIAL_TOOLS}
            officialToolNeedsConfig={{ 'image-understanding': true }}
          />
        </ImagePreviewProvider>
      </ToastProvider>
    );
    const view = render(tree('mimo-v2.5'));

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => new File(['png'], 'clip.png', { type: 'image/png' }) }],
      },
    });
    await screen.findByRole('button', { name: 'clip.png' });

    view.rerender(tree('mimo-v2.5-pro'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '看一下这张图' } });
    fireEvent.click(screen.getByTitle(/发送/));

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.getByText(/图片理解未就绪/)).toBeInTheDocument();
  });

  it('preserves text typed while a pasted file import is still pending', async () => {
    const user = userEvent.setup();
    let resolveImport!: (value: { success: boolean; files: string[] }) => void;
    workspaceMocks.service.importBase64Files.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve;
      }),
    );

    renderInput({ mode: 'launcher', workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');
    const file = new File(['hello'], 'pasted.txt', { type: 'text/plain' });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: 'file',
            getAsFile: () => file,
          },
        ],
      },
    });

    await waitFor(() => expect(workspaceMocks.service.importBase64Files).toHaveBeenCalled());
    await user.type(textarea, 'keep me');

    await act(async () => {
      resolveImport({ success: true, files: ['agenteam_files/pasted.txt'] });
    });

    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toContain('keep me');
      expect((textarea as HTMLTextAreaElement).value).toContain('@agenteam_files/pasted.txt');
    });
  });

  it('copies dropped filesystem paths as workspace file references through the imperative handle', async () => {
    const ref = createRef<SimpleChatInputHandle>();
    renderInput({ mode: 'launcher', ref, workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');

    await act(async () => {
      const handle = ref.current;
      if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
      await handle.processDroppedFilePaths(['/tmp/report.pdf']);
    });

    await waitFor(() => expect(textarea).toHaveValue('@agenteam_files/report.pdf '));
    expect(workspaceMocks.service.copyPaths).toHaveBeenCalledWith({
      sourcePaths: ['/tmp/report.pdf'],
      targetDir: 'agenteam_files',
      autoRename: true,
    });
  });

  it('preserves text typed while a dropped path copy is still pending', async () => {
    const user = userEvent.setup();
    const ref = createRef<SimpleChatInputHandle>();
    let resolveCopy!: (value: { success: boolean; copiedFiles: Array<{ targetPath: string }> }) => void;
    workspaceMocks.service.copyPaths.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCopy = resolve;
      }),
    );

    renderInput({ mode: 'launcher', ref, workspacePath: '/workspace' });
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');

    const handle = ref.current;
    if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
    const copyPromise = handle.processDroppedFilePaths(['/tmp/report.pdf']);
    await waitFor(() => expect(workspaceMocks.service.copyPaths).toHaveBeenCalled());
    await user.type(textarea, 'keep me');

    await act(async () => {
      resolveCopy({ success: true, copiedFiles: [{ targetPath: 'agenteam_files/report.pdf' }] });
      await copyPromise;
    });

    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toContain('keep me');
      expect((textarea as HTMLTextAreaElement).value).toContain('@agenteam_files/report.pdf');
    });
  });

  it('does not write a completed file import into a different workspace draft', async () => {
    const user = userEvent.setup();
    const ref = createRef<SimpleChatInputHandle>();
    let resolveCopy!: (value: { success: boolean; copiedFiles: Array<{ targetPath: string }> }) => void;
    workspaceMocks.service.copyPaths.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCopy = resolve;
      }),
    );
    const renderComposer = (workspacePath: string) => (
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            ref={ref}
            runtime="codex"
            mode="launcher"
            isLoading={false}
            onSend={vi.fn()}
            workspacePath={workspacePath}
          />
        </ImagePreviewProvider>
      </ToastProvider>
    );
    const view = render(renderComposer('/workspace-a'));
    const textarea = screen.getByPlaceholderText('派发任务，使用 @ 指定智能体');

    const handle = ref.current;
    if (!handle?.processDroppedFilePaths) throw new Error('SimpleChatInput ref was not mounted');
    const copyPromise = handle.processDroppedFilePaths(['/tmp/report.pdf']);
    await waitFor(() => expect(workspaceMocks.service.copyPaths).toHaveBeenCalled());

    view.rerender(renderComposer('/workspace-b'));
    await user.type(textarea, 'workspace B draft');
    await act(async () => {
      resolveCopy({ success: true, copiedFiles: [{ targetPath: 'agenteam_files/report.pdf' }] });
      await copyPromise;
    });

    expect(textarea).toHaveValue('workspace B draft');
  });

  it('toggles session knowledge base bindings from the chat tool menu', async () => {
    const onToggleKb = vi.fn();
    render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            isLoading={false}
            onSend={vi.fn()}
            knowledgeBases={[
              { id: 'kb_111111111111', name: '产品知识库', description: '设计文档' },
            ]}
            sessionKnowledgeBaseIds={[]}
            onSessionKnowledgeBaseToggle={onToggleKb}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '插件' }));
    const kbSwitch = await screen.findByRole('switch', { name: '产品知识库' });
    expect(kbSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(kbSwitch);
    expect(onToggleKb).toHaveBeenCalledWith('kb_111111111111', true);
  });
});

describe('Antigravity effective permission presentation', () => {
  it.each([
    ['accept-edits', 'dangerously-skip-permissions', '请求批准', '完全自主'],
    ['dangerously-skip-permissions', 'accept-edits', '完全自主', '请求批准'],
  ])('applies %s -> %s without showing the legacy restart-pending hint', async (effective, desired, activeLabel, desiredLabel) => {
    await i18n.changeLanguage('zh-CN');
    const change = vi.fn();
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      isLoading: true, permissionMode: desired as PermissionMode, effectivePermissionMode: effective, onPermissionModeChange: change });
    const toolbar = screen.getByTitle('切换执行模式');
    expect(toolbar).toHaveTextContent(activeLabel);
    expect(toolbar).not.toHaveTextContent('待生效');
    fireEvent.click(toolbar);
    expect(screen.queryByText(/待生效/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(desiredLabel, { exact: true }));
    expect(change).toHaveBeenCalledWith(desired);
  });
  it.each([null, 'dangerously-skip-permissions'])('shows authoritative readback %s without claiming an unconfirmed permission', async effective => {
    await i18n.changeLanguage('zh-CN');
    renderInput({ runtime: 'antigravity', runtimePermissionModes: ANTIGRAVITY_PERMISSION_MODES,
      isLoading: true, permissionMode: 'dangerously-skip-permissions' as PermissionMode, effectivePermissionMode: effective });
    const toolbar = screen.getByTitle('切换执行模式');
    expect(toolbar).toHaveTextContent(effective === null ? '正在读取权限' : '完全自主');
    expect(toolbar).not.toHaveTextContent('待生效');
    if (effective === null) expect(toolbar).not.toHaveTextContent('完全自主');
  });
});

describe('Unified GroupedModelList & Antigravity 4-state minimal degradation', () => {
  const sampleApiProvider = {
    id: 'anthropic-sub',
    name: 'Anthropic',
    vendor: 'Anthropic',
    cloudProvider: 'Anthropic',
    type: 'subscription',
    isBuiltin: true,
    config: {},
    primaryModel: 'claude-sonnet-4-6',
    models: [{ model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6', modelSeries: 'claude' }],
  } as Provider;

  const forbiddenLegacyProvider = {
    ...sampleApiProvider,
    id: 'antigravity-sub',
    name: 'Legacy Antigravity Proxy',
    primaryModel: 'gemini-legacy',
    models: [{ model: 'gemini-legacy', modelName: 'Legacy Gemini', modelSeries: 'gemini' }],
  } as Provider;

  const poc4RawModels = [
    { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
    { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
    { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
    { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
    { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)' },
    { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
    { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
    { value: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator' },
  ];

  it('hides Antigravity completely when not_installed and never exposes antigravity-sub', async () => {
    await i18n.changeLanguage('zh-CN');
    renderInput({
      runtime: 'builtin',
      provider: sampleApiProvider,
      providers: [sampleApiProvider, forbiddenLegacyProvider],
      providerVerifyStatus: { 'anthropic-sub': { status: 'valid', verifiedAt: new Date().toISOString() } },
      availableProviderIds: ['anthropic-sub', 'antigravity-sub'],
      selectedModel: 'claude-sonnet-4-6',
      antigravityCatalog: { readiness: 'not_installed', models: [] },
    });
    fireEvent.click(screen.getByTitle('切换模型'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Anthropic' })).toBeVisible());
    expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
    expect(screen.queryByText('Legacy Antigravity Proxy')).not.toBeInTheDocument();
  });

  it.each(['anthropic-sub', 'xai-sub', 'codex-sub', 'antigravity-cli'])(
    'hides unavailable %s despite saved session evidence and restores it when ready', async id => {
      await i18n.changeLanguage('zh-CN');
      const api = { ...sampleApiProvider, id: 'key', type: 'api' as const, name: 'Key provider' };
      const input = (ready: boolean) => (
        <ToastProvider><ImagePreviewProvider>
          <SimpleChatInput runtime="builtin" isLoading={false} onSend={vi.fn()}
            provider={api} selectedModel={api.primaryModel}
            providers={id === 'antigravity-cli' ? [api] : [api, {
              ...(id === 'codex-sub' ? MANAGED_CODEX_PROVIDER : sampleApiProvider),
              id, name: 'Subscription', runtimeReady: ready, models: sampleApiProvider.models,
            }]}
            apiKeys={{ key: 'valid' }} availableProviderIds={['key', id]}
            providerVerifyStatus={{ [id]: { status: ready ? 'valid' : 'invalid',
              accountEmail: 'old@example.org', verifiedAt: '2026-01-01T00:00:00Z' } }}
            antigravityCatalog={id === 'antigravity-cli' ? {
              readiness: ready ? 'ready' : 'auth_required', models: poc4RawModels,
            } : null}
          />
        </ImagePreviewProvider></ToastProvider>
      );
      const view = render(input(false));
      fireEvent.click(screen.getByTitle('切换模型'));
      await screen.findByRole('button', { name: 'Key provider' });
      const name = id === 'antigravity-cli' ? 'Antigravity' : 'Subscription';
      expect(screen.queryByRole('button', { name })).toBeNull();
      view.rerender(input(true));
      expect(await screen.findByRole('button', { name })).toBeVisible();
      view.rerender(input(false));
      expect(screen.queryByRole('button', { name })).toBeNull();
    },
  );

  it('folds Antigravity models into families and hides reasoning effort for 0-tier Orchestrator while keeping 4-tier/3-tier', async () => {
    await i18n.changeLanguage('zh-CN');
    const onBuiltinModelSelect = vi.fn();
    const view = render(
      <ToastProvider><ImagePreviewProvider>
        <SimpleChatInput
          runtime="builtin"
          isLoading={false}
          onSend={vi.fn()}
          provider={sampleApiProvider}
          providers={[sampleApiProvider]}
          availableProviderIds={['anthropic-sub']}
          activeProviderGroupId="antigravity-cli"
          selectedModel="gemini-4-neon"
          onBuiltinModelSelect={onBuiltinModelSelect}
          onReasoningEffortChange={vi.fn()}
          antigravityCatalog={{ readiness: 'ready', models: poc4RawModels }}
        />
      </ImagePreviewProvider></ToastProvider>,
    );
    fireEvent.click(screen.getByTitle('切换模型'));
    await waitFor(() => expect(screen.getByTitle('Gemini 4 Neon')).toBeVisible());
    expect(screen.getByTitle('Gemini 4 Carbon')).toBeVisible();
    expect(screen.getByTitle('Gemini Pro Orchestrator')).toBeVisible();
    expect(screen.queryByTitle('Gemini 4 Neon (High)')).not.toBeInTheDocument();
    // 4-tier family shows reasoning effort right column directly with 4 real tiers
    const choices = await screen.findByRole('group', { name: '推理强度' });
    await waitFor(() => expect(within(choices).getByText('Low')).toBeVisible());
    expect(within(choices).getByText('Medium')).toBeVisible();
    expect(within(choices).getByText('High')).toBeVisible();
    expect(within(choices).getByText('XHigh')).toBeVisible();

    // Switch to 0-tier Orchestrator family -> right column stays stable with silent unavailable state
    view.rerender(
      <ToastProvider><ImagePreviewProvider>
        <SimpleChatInput
          runtime="builtin"
          isLoading={false}
          onSend={vi.fn()}
          provider={sampleApiProvider}
          providers={[sampleApiProvider]}
          availableProviderIds={['anthropic-sub']}
          activeProviderGroupId="antigravity-cli"
          selectedModel="gemini-pro-orchestrator"
          onBuiltinModelSelect={onBuiltinModelSelect}
          onReasoningEffortChange={vi.fn()}
          antigravityCatalog={{ readiness: 'ready', models: poc4RawModels }}
        />
      </ImagePreviewProvider></ToastProvider>,
    );
    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'open');
    const rightColumn = document.querySelector('[data-reasoning-column]')!;
    expect(rightColumn).toHaveAttribute('data-reasoning-state', 'unavailable');
    expect(within(rightColumn as HTMLElement).getByText('不可调节')).toBeVisible();
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
  });

  it('requires two-step click confirmation for reasoning-capable Antigravity models and keeps one-click for 0-tier Orchestrator', async () => {
    await i18n.changeLanguage('zh-CN');
    const user = userEvent.setup();
    const onBuiltinModelSelect = vi.fn();
    const onReasoningEffortChange = vi.fn();
    render(
      <ToastProvider><ImagePreviewProvider>
        <SimpleChatInput
          runtime="builtin"
          isLoading={false}
          onSend={vi.fn()}
          provider={sampleApiProvider}
          providers={[sampleApiProvider]}
          availableProviderIds={['anthropic-sub']}
          activeProviderGroupId="antigravity-cli"
          selectedModel="gemini-4-neon"
          onBuiltinModelSelect={onBuiltinModelSelect}
          onReasoningEffortChange={onReasoningEffortChange}
          antigravityCatalog={{ readiness: 'ready', models: poc4RawModels }}
        />
      </ImagePreviewProvider></ToastProvider>,
    );

    await user.click(screen.getByTitle('切换模型'));
    const carbonBtn = await screen.findByTitle('Gemini 4 Carbon');

    // Step 1: click reasoning-capable Gemini 4 Carbon -> locks in right column without committing or closing
    await user.click(carbonBtn);
    expect(onBuiltinModelSelect).not.toHaveBeenCalled();
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();

    // Step 2: click effort tier -> commits both model and effort, then closes
    const choices = screen.getByRole('group', { name: '推理强度' });
    await user.click(within(choices).getByRole('button', { name: /^Low/ }));
    expect(onBuiltinModelSelect).toHaveBeenCalledWith({
      providerId: 'antigravity-cli',
      model: 'gemini-4-carbon',
    });
    expect(onReasoningEffortChange).toHaveBeenCalledWith('low');
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();

    // Reopen and click 0-tier Orchestrator -> commits immediately in one click
    onBuiltinModelSelect.mockClear();
    onReasoningEffortChange.mockClear();
    await user.click(screen.getByTitle('切换模型'));
    await user.click(await screen.findByTitle('Gemini Pro Orchestrator'));
    expect(onBuiltinModelSelect).toHaveBeenCalledWith({
      providerId: 'antigravity-cli',
      model: 'gemini-pro-orchestrator',
    });
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeInTheDocument();
  });
});

describe('Quota card switch-model integration', () => {
  it.each([
    ['chat', 'codex', 'codex', 'gpt-5.4-codex', 'gpt-5.3-codex', 'GPT-5.3 Codex'],
    ['chat', 'claude-code', 'claude', 'claude-opus-4-6', 'claude-sonnet-4-6', 'Claude Sonnet 4.6'],
    ['launcher', 'codex', 'codex', 'gpt-5.4-codex', 'gpt-5.3-codex', 'GPT-5.3 Codex'],
  ] as const)(
    'opens the model selector and switches model from the exhausted quota card in %s (%s)',
    async (mode, runtime, quotaProvider, currentModel, nextModel, nextLabel) => {
      await i18n.changeLanguage('zh-CN');
      const now = Date.now();
      workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
        if (cmd === 'cmd_subscription_quota_state') {
          return {
            readings: [{
              provider: quotaProvider,
              windowKey: 'five_hour',
              utilization: 100,
              resetsAt: now + 60 * 60_000,
              status: 'rejected',
              windowMinutes: 300,
              observedAt: now - 30_000,
              source: `${quotaProvider}-runtime`,
            }],
          };
        }
        return {};
      });

      const user = userEvent.setup();
      const onModelChange = vi.fn();
      renderInput({
        mode,
        runtime,
        selectedModel: currentModel,
        runtimeModels: [
          { value: currentModel, displayName: 'Current Model', isDefault: true },
          { value: nextModel, displayName: nextLabel },
        ],
        onModelChange,
      });

      const quotaTrigger = await screen.findByRole('button', { name: /查看全部订阅额度/ });
      await user.click(quotaTrigger);

      const switchBtn = await screen.findByRole('button', { name: '换模型' });
      await user.click(switchBtn);

      const nextModelBtn = await screen.findByRole('button', { name: nextLabel });
      expect(nextModelBtn).toBeVisible();
      await user.click(nextModelBtn);

      expect(onModelChange).toHaveBeenCalledWith(nextModel);
    },
  );

  it('opens the builtin provider model list from the exhausted quota card and switches model', async () => {
    await i18n.changeLanguage('zh-CN');
    const now = Date.now();
    workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') {
        return {
          readings: [{
            provider: 'claude',
            windowKey: 'five_hour',
            utilization: 100,
            resetsAt: now + 60 * 60_000,
            status: 'rejected',
            windowMinutes: 300,
            observedAt: now - 30_000,
            source: 'claude-sdk',
          }],
        };
      }
      return {};
    });

    const user = userEvent.setup();
    const onModelChange = vi.fn();
    const claudeSubProvider = {
      id: 'anthropic-sub',
      name: 'Claude 订阅',
      vendor: 'Anthropic',
      cloudProvider: '模型官方',
      type: 'subscription',
      primaryModel: 'claude-opus-4-6',
      isBuiltin: true,
      config: {},
      models: [
        { model: 'claude-opus-4-6', modelName: 'Claude Opus 4.6' },
        { model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' },
      ],
    } as Provider;

    renderInput({
      mode: 'chat',
      runtime: 'builtin',
      provider: claudeSubProvider,
      providers: [claudeSubProvider],
      providerVerifyStatus: { 'anthropic-sub': { status: 'valid', verifiedAt: new Date().toISOString() } },
      availableProviderIds: ['anthropic-sub'],
      selectedModel: 'claude-opus-4-6',
      onModelChange,
    });

    const quotaTrigger = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    await user.click(quotaTrigger);
    await user.click(await screen.findByRole('button', { name: '换模型' }));

    const nextModelBtn = await screen.findByRole('button', { name: 'Claude Sonnet 4.6' });
    expect(nextModelBtn).toBeVisible();
    await user.click(nextModelBtn);

    expect(onModelChange).toHaveBeenCalledWith('claude-sonnet-4-6');
  });

  it('shows the lock warning instead of failing silently when config controls are locked', async () => {
    await i18n.changeLanguage('zh-CN');
    const now = Date.now();
    workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') {
        return {
          readings: [{
            provider: 'codex',
            windowKey: 'five_hour',
            utilization: 100,
            resetsAt: now + 60 * 60_000,
            status: 'rejected',
            windowMinutes: 300,
            observedAt: now - 30_000,
            source: 'codex-runtime',
          }],
        };
      }
      return {};
    });

    const user = userEvent.setup();
    renderInput({
      mode: 'chat',
      runtime: 'codex',
      selectedModel: 'gpt-5.4-codex',
      runtimeModels: [
        { value: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', isDefault: true },
        { value: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex' },
      ],
      composerConfigLockedReason: '定时任务运行中，暂不可切换模型',
    });

    const quotaTrigger = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    await user.click(quotaTrigger);
    await user.click(await screen.findByRole('button', { name: '换模型' }));

    expect(screen.queryByRole('button', { name: 'GPT-5.3 Codex' })).not.toBeInTheDocument();
    expect(await screen.findByText('定时任务运行中，暂不可切换模型')).toBeInTheDocument();
  });

  it.each(['launcher', 'chat'] as const)(
    'shows Antigravity quota instead of leaking Codex quota in %s when runtime is antigravity and fallback provider is codex-sub',
    async (mode) => {
      await i18n.changeLanguage('zh-CN');
      const now = Date.now();
      workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
        if (cmd === 'cmd_subscription_quota_state') {
          return {
            readings: [
              {
                provider: 'codex',
                windowKey: 'codex:secondary',
                utilization: 100,
                resetsAt: now + 3 * 24 * 60 * 60_000,
                status: 'rejected',
                windowMinutes: 10_080,
                observedAt: now - 30_000,
                source: 'codex',
              },
              {
                provider: 'antigravity',
                windowKey: 'gemini-weekly',
                utilization: 20,
                resetsAt: now + 5 * 24 * 60 * 60_000,
                status: 'allowed',
                windowMinutes: 10_080,
                observedAt: now - 30_000,
                source: 'antigravity-cli',
              },
            ],
          };
        }
        return {};
      });

      const staleCodexProvider = {
        id: 'codex-sub',
        name: 'Codex 订阅',
        vendor: 'OpenAI',
        cloudProvider: '模型官方',
        type: 'subscription',
        primaryModel: 'gpt-5.4-codex',
        isBuiltin: true,
        config: {},
        models: [{ model: 'gpt-5.4-codex', modelName: 'GPT-5.4 Codex' }],
      } as Provider;

      renderInput({
        mode,
        runtime: 'antigravity',
        provider: staleCodexProvider,
        providers: [staleCodexProvider],
        availableProviderIds: ['codex-sub'],
        selectedModel: 'gemini-4-neon',
        runtimeModels: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true }],
      });

      const quotaTrigger = await screen.findByRole('button', { name: /查看全部订阅额度/ });
      expect(quotaTrigger).toBeVisible();
      expect(quotaTrigger.getAttribute('aria-label')).toContain('Antigravity');
      expect(quotaTrigger.getAttribute('aria-label')).toContain('20%');
      expect(quotaTrigger.getAttribute('aria-label')).not.toContain('Codex');
    },
  );

  it('hides the quota ring when an external-runtime session switches in-place to an API-key provider', async () => {
    await i18n.changeLanguage('zh-CN');
    const now = Date.now();
    workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') {
        return {
          readings: [
            {
              provider: 'antigravity',
              windowKey: 'gemini-weekly',
              utilization: 25,
              resetsAt: now + 5 * 24 * 60 * 60_000,
              status: 'allowed',
              windowMinutes: 10_080,
              observedAt: now - 30_000,
              source: 'antigravity-cli',
            },
          ],
        };
      }
      return {};
    });

    renderInput({
      mode: 'chat',
      runtime: 'antigravity',
      activeProviderGroupId: 'deepseek',
      selectedModel: 'deepseek-chat',
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /查看全部订阅额度/ })).not.toBeInTheDocument();
    });
  });

  it('switches the quota ring to the active target when an external-runtime session switches in-place to another CLI subscription', async () => {
    await i18n.changeLanguage('zh-CN');
    const now = Date.now();
    workspaceMocks.discovery.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') {
        return {
          readings: [
            {
              provider: 'antigravity',
              windowKey: 'gemini-weekly',
              utilization: 25,
              resetsAt: now + 5 * 24 * 60 * 60_000,
              status: 'allowed',
              windowMinutes: 10_080,
              observedAt: now - 30_000,
              source: 'antigravity-cli',
            },
            {
              provider: 'claude',
              windowKey: 'five_hour',
              utilization: 60,
              resetsAt: now + 2 * 60 * 60_000,
              status: 'allowed',
              windowMinutes: 300,
              observedAt: now - 30_000,
              source: 'claude-code',
            },
          ],
        };
      }
      return {};
    });

    renderInput({
      mode: 'chat',
      runtime: 'antigravity',
      activeProviderGroupId: 'claude-code-cli',
      selectedModel: 'claude-sonnet-4-6',
    });

    const claudeTrigger = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(claudeTrigger).toBeVisible();
    expect(claudeTrigger.getAttribute('aria-label')).toContain('Claude');
    expect(claudeTrigger.getAttribute('aria-label')).toContain('60%');
    expect(claudeTrigger.getAttribute('aria-label')).not.toContain('Antigravity');
  });
});

describe('Mention popup auto-dismiss and compact sizing', () => {
  it('closes the @ mention popup on sentence punctuation and renders compact height without a fixed tall box on 0 matches', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([]);
    try {
      workspaceMocks.discovery.mockResolvedValue({
        items: [
          {
            selector: 'advisor',
            name: '顾问团队',
            isLocal: true,
            deviceId: null,
            deviceName: null,
            platform: null,
            description: null,
            source: null,
          },
        ],
        complete: true,
        networkStatus: 'signedOut',
        authGeneration: 0,
        principalId: null,
        networkId: null,
      });
      const onSend = renderInput({ workspacePath: '/ws' });
      const textbox = screen.getByRole('textbox');

      // Short 0-match query: compact popup (no fixed height style) shows "没有匹配结果"
      fireEvent.change(textbox, { target: { value: '@', selectionStart: 1 } });
      fireEvent.change(textbox, { target: { value: '@中只显示', selectionStart: 5 } });
      const emptyNotice = await screen.findByText('没有匹配结果');
      const popoverEl = emptyNotice.closest('[role="listbox"]')?.parentElement as HTMLElement;
      expect(popoverEl).toBeTruthy();
      expect(popoverEl.style.height).toBe('');

      // Sentence punctuation (Chinese comma) immediately exits @ mention mode
      fireEvent.change(textbox, { target: { value: '@中只显示，不显示定时', selectionStart: 11 } });
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());

      // Enter sends normally instead of being swallowed
      fireEvent.keyDown(textbox, { key: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    } finally {
      sessionsSpy.mockRestore();
    }
  });

  it('auto-hides on long 0-match queries and re-opens when backspacing back into a matching query', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      {
        id: 'advisor-session-1',
        agentDir: '/other/advisor',
        title: '顾问团队负责人',
        createdAt: '2026-12-06T00:00:00.000Z',
        lastActiveAt: '2026-12-06T02:00:00.000Z',
      },
    ]);
    try {
      renderInput({ workspacePath: '/ws' });
      const textbox = screen.getByRole('textbox');

      fireEvent.change(textbox, { target: { value: '@', selectionStart: 1 } });
      await screen.findByRole('tablist', { name: '团队' });

      // Continue typing a long unmatched phrase (>= 12 chars, no punctuation)
      const longUnmatched = '@中只显示Session对话不显示定时';
      fireEvent.change(textbox, { target: { value: longUnmatched, selectionStart: longUnmatched.length } });
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());

      // Backspacing into a matching query re-opens the popup seamlessly
      fireEvent.change(textbox, { target: { value: '@顾问', selectionStart: 3 } });
      expect(await screen.findByText((_, node) => node?.textContent === '顾问团队负责人')).toBeInTheDocument();
    } finally {
      sessionsSpy.mockRestore();
    }
  });

  it('navigates teams/agents via keyboard, displays @AgentName + chip, supports atomic Backspace, and sends @Session-id token', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      {
        id: 'local-agent-1',
        agentDir: '/ws',
        title: '研发主力',
        createdAt: '2026-12-06T00:00:00.000Z',
        lastActiveAt: '2026-12-06T03:00:00.000Z',
      },
      {
        id: 'advisor-lead-9',
        agentDir: '/other/advisor',
        title: '架构顾问',
        createdAt: '2026-12-06T00:00:00.000Z',
        lastActiveAt: '2026-12-06T04:00:00.000Z',
      },
    ]);
    try {
      const onSend = vi.fn().mockResolvedValue(false);
      renderInput({ workspacePath: '/ws', onSend });
      const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;

      fireEvent.change(textbox, { target: { value: '请 @', selectionStart: 3 } });
      await screen.findByRole('option', { name: '研发主力' });

      // Switch to left teams pane, move down to second team, and press Enter to insert its agent
      fireEvent.keyDown(textbox, { key: 'ArrowLeft' });
      fireEvent.keyDown(textbox, { key: 'ArrowDown' });
      await screen.findByRole('option', { name: '架构顾问' });
      fireEvent.keyDown(textbox, { key: 'Enter' });

      expect(textbox.value).toBe('请 @架构顾问 ');
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());

      // Chip & inline backdrop both mark the agent mention with its sessionId
      const chips = screen.getByTestId('chat-input-file-mention-chips');
      const chip = chips.querySelector('[data-mention-kind="agent"][data-session-mention="advisor-lead-9"]');
      expect(chip).toBeTruthy();
      expect(chip).toHaveTextContent('架构顾问');
      expect(chip?.querySelector('svg')).toBeTruthy();

      // Sending translates `@架构顾问` back to `@Session-id:advisor-lead-9`
      fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      expect(onSend).toHaveBeenLastCalledWith('请 @Session-id:advisor-lead-9', undefined, undefined, undefined, expect.any(Function));

      // Atomic Backspace at the end of `@架构顾问` removes the entire mention in one keystroke
      textbox.setSelectionRange('请 @架构顾问'.length, '请 @架构顾问'.length);
      fireEvent.keyDown(textbox, { key: 'Backspace' });
      await waitFor(() => expect(textbox.value).toBe('请  '));
    } finally {
      sessionsSpy.mockRestore();
    }
  });

  it('hydrates prefilled @Session-id drafts via setValue into readable @AgentName and restores @Session-id on send', async () => {
    await i18n.changeLanguage('zh-CN');
    const sessionsSpy = vi.spyOn(sessionClient, 'getSessions').mockResolvedValue([
      {
        id: '5e2a9865-28b3-4846-8d50-c3dda95a7a9a',
        agentDir: '/ws',
        title: '项目负责人',
        createdAt: '2026-12-06T00:00:00.000Z',
        lastActiveAt: '2026-12-06T04:00:00.000Z',
      },
    ]);
    try {
      const ref = createRef<SimpleChatInputHandle>();
      const onSend = vi.fn().mockResolvedValue(true);
      renderInput({ ref, workspacePath: '/ws', onSend });
      act(() => {
        ref.current!.setValue('请先阅读 @Session-id:5e2a9865-28b3-4846-8d50-c3dda95a7a9a 再继续');
      });

      const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
      await waitFor(() => expect(textbox.value).toBe('请先阅读 @项目负责人 再继续'));
      expect(ref.current!.getCurrentValue()).toBe('请先阅读 @Session-id:5e2a9865-28b3-4846-8d50-c3dda95a7a9a 再继续');

      fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      expect(onSend).toHaveBeenLastCalledWith(
        '请先阅读 @Session-id:5e2a9865-28b3-4846-8d50-c3dda95a7a9a 再继续',
        undefined,
        undefined,
        undefined,
        expect.any(Function),
      );
    } finally {
      sessionsSpy.mockRestore();
    }
  });
});

describe('SimpleChatInput composer input behavior', () => {
  it('keeps textarea auto-resize working for multiline drafts while egress send is blocked', () => {
    const blockedSpy = vi.spyOn(EgressRestriction, 'useEgressSendBlocked').mockReturnValue(true);
    const onSend = vi.fn();
    try {
      renderInput({
        mode: 'chat',
        runtime: 'codex',
        usesExternalRuntimeControls: false,
        provider: { ...MANAGED_CODEX_PROVIDER, runtimeReady: true },
        selectedModel: 'saved-codex-model',
        onSend,
      });
      const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
      Object.defineProperty(textbox, 'offsetParent', { configurable: true, value: document.body });
      Object.defineProperty(textbox, 'scrollHeight', { configurable: true, value: 120 });

      fireEvent.change(textbox, { target: { value: 'line 1\nline 2\nline 3\nline 4' } });
      expect(textbox.style.height).toBe('120px');

      // Enter submission remains blocked while egress is restricted
      fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      blockedSpy.mockRestore();
    }
  });
});

describe('slash boundaries', () => {
  beforeEach(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    return () => {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    };
  });

  function setup() {
    const user = userEvent.setup();
    const action = vi.fn();
    const send = renderInput({ onSlashAction: action, showBuiltinSdkSlashCommands: false });
    const box = screen.getByRole('textbox');
    box.focus();
    return { user, action, send, box };
  }

  it.each(['https://console.agenteamhub.com/', '/opt/agenteam-hub/', '/goal', '/', '一段文字 /'])(
    'pastes %s as plain text', async text => {
      const { user, action, send, box } = setup();
      await user.paste(text);
      expect(box).toHaveValue(text);
      expect(screen.queryByText('/goal', { selector: 'span' })).not.toBeInTheDocument();
      await user.keyboard('{Enter}');
      expect(action).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalled();
    },
  );

  it.each(['https://console.agenteamhub.com/', 'foo/bar/', 'a/b'])('ignores typed %s', async text => {
    const { user } = setup();
    for (const char of text) {
      await user.keyboard(char);
      if (char === '/') expect(screen.queryByText('/goal', { selector: 'span' })).not.toBeInTheDocument();
    }
  });

  it.each(['/', '/go', '前文 /go', '前文\n/go', '前文\t/go'])('selects typed %s', async text => {
    const { action, box, user } = setup();
    const prefix = text.slice(0, text.indexOf('/'));
    if (prefix) fireEvent.change(box, { target: { value: prefix } });
    await user.keyboard(text.slice(prefix.length));
    expect(await screen.findByText('/goal')).toBeInTheDocument();
    await user.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    expect(action).toHaveBeenCalledWith('goal');
  });

  it('closes on paste and accepts the next typed slash', async () => {
    const { user, action } = setup();
    await user.keyboard('/');
    expect(await screen.findByText('/goal')).toBeInTheDocument();
    await user.paste('goal');
    expect(screen.queryByText('/goal', { selector: 'span' })).not.toBeInTheDocument();
    await user.keyboard(' /');
    await user.click(await screen.findByText('/goal'));
    expect(action).toHaveBeenCalledWith('goal');
  });

  it('handles clipboard paste without inputType and then a typed slash', async () => {
    const { box, user } = setup();
    fireEvent.paste(box, { clipboardData: { items: [], getData: () => '/' } });
    fireEvent.change(box, { target: { value: '/' } });
    expect(screen.queryByText('/goal', { selector: 'span' })).not.toBeInTheDocument();
    await user.keyboard(' /');
    expect(await screen.findByText('/goal', { selector: 'span' })).toBeInTheDocument();
  });

  it('recognizes insertFromPaste without a clipboard event', () => {
    const { box } = setup();
    fireEvent.input(box, { target: { value: '/' }, inputType: 'insertFromPaste' });
    expect(screen.queryByText('/goal', { selector: 'span' })).not.toBeInTheDocument();
  });
});

describe('launcher composer band', () => {
  it('places the team control first inside a single writing card', () => {
    renderInput({ mode: 'launcher', contextHeader: <button>Team picker</button> });
    const input = screen.getByRole('textbox');
    const card = input.closest('.composer-surface')!;
    const team = screen.getByText('Team picker');
    expect(input.closest('.composer-tray')).toBeNull();
    expect(card).toHaveClass('launcher-composer', 'rounded-[var(--radius-composer)]');
    expect(card).not.toHaveAttribute('data-attached');
    expect(card.firstElementChild).toBe(team);
    expect(card).not.toHaveClass('overflow-hidden');
    team.focus();
    expect(card.contains(document.activeElement)).toBe(true);
    input.focus();
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it.each(['cron', 'goal'] as const)('joins the single launcher card to the %s bar', async kind => {
    await i18n.changeLanguage('en-US');
    renderInput({
      mode: 'launcher',
      contextHeader: <button>Team picker</button>,
      cronModeEnabled: true,
      cronConfig: kind === 'cron'
        ? { taskKind: 'cron', intervalMinutes: 30, schedule: { kind: 'every', minutes: 30 } }
        : { taskKind: 'goal', intervalMinutes: 0, schedule: { kind: 'loop' } },
    });
    expect(screen.getByText(kind === 'cron' ? 'Run every 30 minutes' : 'Goal Mode')).toBeInTheDocument();
    const card = screen.getByRole('textbox').closest('.composer-surface')!;
    expect(card).toHaveAttribute('data-attached', 'true');
    expect(card).toHaveClass('rounded-t-none', 'border-t-0');
  });

  it('keeps plain chat on its original single surface', () => {
    renderInput();
    const input = screen.getByRole('textbox');
    expect(input.closest('.composer-tray')).toBeNull();
    expect(input.closest('.launcher-composer')).toBeNull();
    expect(input.closest('.composer-surface')).toHaveClass('rounded-[var(--radius-composer)]');
  });
});
