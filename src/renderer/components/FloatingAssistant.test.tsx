import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

import FloatingAssistant, {
  FLOATING_ASSISTANT_POS_STORAGE_KEY,
  FLOATING_ASSISTANT_SESSION_STORAGE_KEY,
  clampFloatingTriggerPosition,
  computeFloatingPanelPosition,
} from './FloatingAssistant';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { SessionDeletionContext } from '@/context/SessionDeletionContext';
import { i18n } from '@/i18n';
import type { Provider } from '@/config/types';
import type { Message } from '@/types/chat';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';

const mockOnModelChange = vi.fn();
const mockUpdateConfig = vi.fn(async () => undefined);
const mockToastInfo = vi.fn();
const mockToastError = vi.fn();
const mockSendMessage = vi.fn(async () => true);
const mockStopResponse = vi.fn(async () => ({ success: true, alreadyStopped: false }));
const mockCreateSession = vi.fn<(...args: unknown[]) => Promise<{ id: string }>>(async () => ({ id: 'atm-sess-1' }));
const mockGetSessions = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
const mockDispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

let mockConfig: Record<string, unknown> = {
  showFloatingAssistant: true,
  defaultPermissionMode: 'fullAgency',
};

let mockTabMessages: Message[] = [];
let mockTabIsLoading = false;

const mockProviders: Provider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    cloudProvider: 'DeepSeek',
    type: 'api',
    config: {},
    isBuiltin: false,
    primaryModel: 'deepseek-chat',
    models: [{ model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' }],
  },
];

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    providers: mockProviders,
    apiKeys: { deepseek: 'sk-test' },
    providerVerifyStatus: {},
    projects: [
      {
        id: 'proj-internal',
        name: 'AgenTeam',
        path: '/home/user/.agenteam',
        internal: true,
      },
    ],
    config: mockConfig,
  }),
}));

vi.mock('@/config/useConfigActions', () => ({
  useConfigActions: () => ({
    addProject: vi.fn(),
    patchProject: vi.fn(),
    updateConfig: mockUpdateConfig,
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    info: mockToastInfo,
    error: mockToastError,
    success: vi.fn(),
  }),
  useToastOptional: () => ({
    info: mockToastInfo,
    error: mockToastError,
    success: vi.fn(),
  }),
}));

vi.mock('@/hooks/useHelperAgentModelDefaults', () => ({
  useHelperAgentModelDefaults: () => ({
    initialProviderId: 'deepseek',
    initialModel: 'deepseek-chat',
    onModelChange: mockOnModelChange,
  }),
}));

vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({
    detections: {
      antigravity: { installed: true, version: '1.6.0' },
      'claude-code': { installed: false },
      codex: { installed: false },
    },
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/useAntigravityCatalog', () => ({
  useAntigravityCatalog: () => ({
    readiness: 'ready',
    models: [
      { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
      { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
    ],
    version: '1.6.0',
    loading: false,
    error: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: (...args: unknown[]) => mockCreateSession(...args),
  getSessions: (...args: unknown[]) => mockGetSessions(...args),
}));

vi.mock('@/api/tauriClient', () => ({
  ensureSessionSidecar: vi.fn(async () => ({ port: 3000, isNew: true })),
  releaseSessionSidecar: vi.fn(async () => true),
}));

vi.mock('@/context/TabProvider', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/context/TabContext', () => ({
  useTabState: () => ({
    messages: mockTabMessages,
    isLoading: mockTabIsLoading,
    isSessionLoading: false,
    agentError: null,
    sendMessage: mockSendMessage,
    stopResponse: mockStopResponse,
  }),
}));

vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="assistant-markdown">{children}</div>,
}));

function renderAssistant(ui: ReactNode) {
  return render(
    <SessionDeletionContext.Provider value={vi.fn(async () => ({ deleted: true })) as never}>
      <ImagePreviewProvider>{ui}</ImagePreviewProvider>
    </SessionDeletionContext.Provider>,
  );
}

describe('FloatingAssistant (ATM Assistant)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockConfig = { showFloatingAssistant: true, defaultPermissionMode: 'fullAgency' };
    mockTabMessages = [];
    mockTabIsLoading = false;
    mockGetSessions.mockResolvedValue([]);
    mockCreateSession.mockResolvedValue({ id: 'atm-sess-1' });
    await i18n.changeLanguage('zh-CN');
  });

  it('uses enlarged trigger & logo dimensions and ATM Assistant naming in zh-CN and en-US', async () => {
    const { container } = renderAssistant(<FloatingAssistant />);

    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger).toHaveAttribute('aria-label', 'ATM 助理');
    expect(trigger.className).toContain('h-14');
    expect(trigger.className).toContain('w-14');
    const logo = trigger.querySelector('svg');
    expect(logo).not.toBeNull();
    expect(logo?.getAttribute('class')).toContain('h-9');
    expect(logo?.getAttribute('class')).toContain('w-9');
    const statusDot = trigger.querySelector('[data-floating-assistant-status-dot]');
    expect(statusDot).not.toBeNull();
    expect(statusDot?.className).toContain('bg-[var(--success)]');
    expect(statusDot?.className).not.toContain('bg-[var(--accent)]');

    await i18n.changeLanguage('en-US');
    expect(trigger).toHaveAttribute('aria-label', 'ATM Assistant');
  });

  it('supports free dragging with threshold, persists position, and clamps within viewport', () => {
    expect(clampFloatingTriggerPosition({ x: -100, y: 9999 }, { width: 1000, height: 700 })).toEqual({
      x: 12,
      y: 700 - 56 - 12,
    });

    const panelNearRightBottom = computeFloatingPanelPosition(
      { x: 932, y: 600 },
      { width: 1000, height: 700 },
    );
    expect(panelNearRightBottom.left).toBeGreaterThanOrEqual(12);
    expect(panelNearRightBottom.left + panelNearRightBottom.width).toBeLessThanOrEqual(1000 - 12);
    expect(panelNearRightBottom.top).toBeGreaterThanOrEqual(12);
    expect(panelNearRightBottom.top + panelNearRightBottom.height).toBeLessThanOrEqual(700 - 12);

    const { container } = renderAssistant(<FloatingAssistant />);
    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;

    // Drag beyond 5px threshold -> moves & persists without opening panel on click
    fireEvent.pointerDown(trigger, { pointerId: 1, button: 0, clientX: 500, clientY: 500 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 420, clientY: 380 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 420, clientY: 380 });
    fireEvent.click(trigger);

    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
    const saved = JSON.parse(window.localStorage.getItem(FLOATING_ASSISTANT_POS_STORAGE_KEY) || '{}');
    expect(saved.version).toBe(2);
    expect(typeof saved.rx).toBe('number');
    expect(typeof saved.ry).toBe('number');
  });

  it('hides ATM Assistant via right-click context menu and invokes onHide + toast', async () => {
    const user = userEvent.setup();
    const onHide = vi.fn(async () => undefined);
    const { container } = renderAssistant(<FloatingAssistant onHide={onHide} />);

    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    fireEvent.contextMenu(trigger, { clientX: 300, clientY: 300 });

    const menuItem = screen.getByRole('menuitem', { name: '隐藏 ATM 助理' });
    expect(menuItem).toBeVisible();
    await user.click(menuItem);

    expect(onHide).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(mockToastInfo).toHaveBeenCalledWith(
        '已隐藏 ATM 助理，可在「设置 → 通用设置」重新开启',
      );
    });
  });

  it('does not render when visible is false', () => {
    const { container } = renderAssistant(<FloatingAssistant visible={false} />);
    expect(container.querySelector('[data-floating-assistant-trigger]')).toBeNull();
  });

  it('sends messages inside the ATM Assistant panel with Antigravity support without opening a main tab', async () => {
    const user = userEvent.setup();
    mockTabMessages = [
      {
        id: 'm1',
        role: 'user',
        content: '之前的提问',
        timestamp: new Date('2026-12-12T10:00:00Z'),
      },
      {
        id: 'm2',
        role: 'assistant',
        content: [{ type: 'text', text: 'ATM 助理的历史回复' }],
        timestamp: new Date('2026-12-12T10:00:02Z'),
      },
    ];

    const { container } = renderAssistant(<FloatingAssistant onNavigateToProviders={vi.fn()} />);

    await user.click(container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();
    expect(screen.getByText('之前的提问')).toBeVisible();
    expect(screen.getByText('ATM 助理的历史回复')).toBeVisible();

    // Select Antigravity -> Gemini 4 Neon
    await user.click(screen.getByRole('button', { name: 'DeepSeek Chat' }));
    await user.click(screen.getByRole('button', { name: 'Antigravity' }));
    await user.click(screen.getByTitle('Gemini 4 Neon'));
    expect(mockOnModelChange).toHaveBeenCalledWith(ANTIGRAVITY_CLI_PROVIDER_ID, 'gemini-4-neon');

    mockDispatchEventSpy.mockClear();
    const textbox = screen.getByRole('textbox');
    await user.type(textbox, '帮我查一下配置');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(mockCreateSession).toHaveBeenCalledWith(
        '/home/user/.agenteam',
        'antigravity',
        expect.objectContaining({ model: 'gemini-4-neon' }),
      );
    });
    await waitFor(() => {
      expect(mockSendMessage).toHaveBeenCalledWith(
        '帮我查一下配置',
        undefined,
        'fullAgency',
        'gemini-4-neon',
        undefined,
        undefined,
        undefined,
        undefined,
      );
    });

    // Panel stays open showing conversation; never dispatches LAUNCH_BUG_REPORT to open a new main tab
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();
    expect(window.localStorage.getItem(FLOATING_ASSISTANT_SESSION_STORAGE_KEY)).toBe('atm-sess-1');
    const launchedBugReport = mockDispatchEventSpy.mock.calls.some(
      ([ev]) => ev instanceof CustomEvent && ev.type === 'agenteam:launch-bug-report',
    );
    expect(launchedBugReport).toBe(false);
  });

  it('closes panel on Escape key', async () => {
    const user = userEvent.setup();
    const { container } = renderAssistant(<FloatingAssistant />);

    await user.click(container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    await user.keyboard('{Escape}');
    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
  });

  it('keeps default non-occluding 80% vertical right-edge ratio consistent across 1280x800 and 1920x1080 fullscreen resize', () => {
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
    };

    setViewport(1280, 800);
    const { container } = renderAssistant(<FloatingAssistant />);
    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    expect(trigger.style.left).toBe('1212px');
    expect(trigger.style.top).toBe('588px');

    setViewport(1920, 1080);
    fireEvent(window, new Event('resize'));
    expect(trigger.style.left).toBe('1852px');
    expect(trigger.style.top).toBe('812px');

    // Expanded panel at default fullscreen ratio stays completely within viewport bounds
    fireEvent.click(trigger);
    const panel = container.querySelector('[data-floating-assistant-panel]') as HTMLElement;
    expect(panel).not.toBeNull();
    const left = Number.parseFloat(panel.style.left);
    const top = Number.parseFloat(panel.style.top);
    const width = Number.parseFloat(panel.style.width);
    const height = Number.parseFloat(panel.style.height);
    expect(left).toBeGreaterThanOrEqual(12);
    expect(left + width).toBeLessThanOrEqual(1920 - 12);
    expect(top).toBeGreaterThanOrEqual(12);
    expect(top + height).toBeLessThanOrEqual(1080 - 12);
  });

  it('preserves user-dragged viewport ratio across fullscreen resize and persists versioned ratio schema', () => {
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
    };

    setViewport(1280, 800);
    const { container } = renderAssistant(<FloatingAssistant />);
    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;

    // Drag left by 600px (from x=1212 -> 612, rx=0.5) and up by 216px (from y=588 -> 372, ry=0.5)
    fireEvent.pointerDown(trigger, { pointerId: 2, button: 0, clientX: 1220, clientY: 600 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 620, clientY: 384 });
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 620, clientY: 384 });

    expect(trigger.style.left).toBe('612px');
    expect(trigger.style.top).toBe('372px');

    const saved = JSON.parse(window.localStorage.getItem(FLOATING_ASSISTANT_POS_STORAGE_KEY) || '{}');
    expect(saved.version).toBe(2);
    expect(saved.rx).toBeCloseTo(0.5, 4);
    expect(saved.ry).toBeCloseTo(0.5, 4);

    // Resize to 1920x1080 fullscreen -> remaps cleanly to 50% of [12, 1852] x [12, 1012] = (932, 512)
    setViewport(1920, 1080);
    fireEvent(window, new Event('resize'));
    expect(trigger.style.left).toBe('932px');
    expect(trigger.style.top).toBe('512px');
  });

  it('self-heals legacy v0.8.12 absolute {x, y} localStorage entries to default non-occluding ratio', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 1080 });
    // Legacy v0.8.12 narrow-window pixel coordinates that would occlude fullscreen chat center
    window.localStorage.setItem(
      FLOATING_ASSISTANT_POS_STORAGE_KEY,
      JSON.stringify({ x: 1208, y: 648 }),
    );

    const { container } = renderAssistant(<FloatingAssistant />);
    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    expect(trigger.style.left).toBe('1852px');
    expect(trigger.style.top).toBe('812px');

    const migrated = JSON.parse(window.localStorage.getItem(FLOATING_ASSISTANT_POS_STORAGE_KEY) || '{}');
    expect(migrated).toEqual({ version: 2, rx: 1, ry: 0.8 });
  });

  it('handles extreme tiny viewports without NaN or out-of-bounds overflow', () => {
    const tiny = { width: 64, height: 64 };
    const clamped = clampFloatingTriggerPosition({ x: 999, y: -50 }, tiny);
    expect(Number.isFinite(clamped.x)).toBe(true);
    expect(Number.isFinite(clamped.y)).toBe(true);
    expect(clamped).toEqual({ x: 12, y: 12 });
  });

  it('collapses many tool calls into a single-line summary bar by default and toggles details on click', async () => {
    const user = userEvent.setup();
    const manyTools = [
      ...Array.from({ length: 32 }, (_, idx) => ({
        type: 'tool_use' as const,
        tool: { id: `b-${idx}`, name: 'Bash', streamIndex: idx, input: { command: `echo ${idx}` } },
      })),
      ...Array.from({ length: 18 }, (_, idx) => ({
        type: 'tool_use' as const,
        tool: { id: `r-${idx}`, name: 'Read', streamIndex: 32 + idx, input: { path: `file-${idx}.ts` } },
      })),
      {
        type: 'server_tool_use' as const,
        tool: { id: 's-1', name: 'Skill', streamIndex: 50, input: { name: 'verify' } },
      },
    ];
    mockTabMessages = [
      {
        id: 'm-many-tools',
        role: 'assistant',
        content: [
          ...manyTools,
          { type: 'text', text: '排查已完成。' },
        ],
        timestamp: new Date('2026-12-14T04:00:00Z'),
      },
    ];

    const { container } = renderAssistant(<FloatingAssistant />);
    await user.click(container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement);

    // Collapsed by default: single compact summary trigger, no 51 flat tool pills
    const summaryBtn = container.querySelector('[data-assistant-tool-summary]') as HTMLButtonElement;
    expect(summaryBtn).not.toBeNull();
    expect(summaryBtn).toHaveAttribute('aria-expanded', 'false');
    expect(summaryBtn.textContent).toContain('51');
    expect(summaryBtn.textContent).toContain('Bash ×32');
    expect(summaryBtn.textContent).toContain('Read ×18');
    expect(container.querySelector('[data-assistant-tool-details]')).toBeNull();

    // Expand details on click
    await user.click(summaryBtn);
    expect(summaryBtn).toHaveAttribute('aria-expanded', 'true');
    const details = container.querySelector('[data-assistant-tool-details]') as HTMLElement;
    expect(details).not.toBeNull();
    expect(details.className).toContain('overflow-y-auto');
    expect(details.querySelectorAll('[data-assistant-tool-item]')).toHaveLength(51);

    // Collapse again on second click
    await user.click(summaryBtn);
    expect(summaryBtn).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('[data-assistant-tool-details]')).toBeNull();
  });

  it('auto-closes the chat panel on outside click without stopping an active running turn', async () => {
    const user = userEvent.setup();
    mockTabIsLoading = true;
    const { container } = renderAssistant(
      <div>
        <div data-testid="outside-app-area">Main Workspace</div>
        <FloatingAssistant />
      </div>,
    );

    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    await user.click(trigger);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // Clicking outside closes the panel UI only, never calls stopResponse
    await user.click(screen.getByTestId('outside-app-area'));
    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
    expect(mockStopResponse).not.toHaveBeenCalled();
  });

  it('does not falsely close panel when clicking inside panel, trigger, HelperModelPicker portal, or SessionHistoryDropdown portal', async () => {
    const user = userEvent.setup();
    mockGetSessions.mockResolvedValue([
      {
        id: 'hist-1',
        agentDir: '/home/user/.agenteam',
        title: '历史排查会话',
        createdAt: '2026-12-13T10:00:00Z',
        lastActiveAt: '2026-12-13T10:05:00Z',
      },
    ]);
    const { container } = renderAssistant(<FloatingAssistant />);

    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    await user.click(trigger);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // 1. Clicking inside panel keeps panel open
    await user.click(screen.getByRole('textbox'));
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // 2. Opening and clicking inside HelperModelPicker portal keeps panel open
    await user.click(screen.getByRole('button', { name: 'DeepSeek Chat' }));
    await user.click(screen.getByRole('button', { name: 'Antigravity' }));
    await user.click(screen.getByTitle('Gemini 4 Neon'));
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // 3. Opening and clicking inside SessionHistoryDropdown portal keeps panel open
    await user.click(screen.getByRole('button', { name: '历史' }));
    const histItem = await screen.findByText('历史排查会话');
    await user.click(histItem);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // 4. Clicking trigger button while open toggles panel closed cleanly without reopen flicker
    await user.click(trigger);
    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
  });
});
