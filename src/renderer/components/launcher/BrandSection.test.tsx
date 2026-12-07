import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { forwardRef, useEffect, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SimpleChatInputHandle } from '@/components/SimpleChatInput';
import type { ModelPickerRuntimeControl } from '@/components/chat-input/ChatModelPickerPopover';
import { MANAGED_CODEX_PROVIDER, type Project } from '@/config/types';
import { i18n } from '@/i18n';
import { ThemeRegistry, ThemeRuntimeProvider } from '@/theme';
import { syntheticTheme } from '@/theme/__tests__/syntheticTheme';
import { agenTeamDefaultTheme } from '@/theme/themes/agenteam-default';

import BrandSection from './BrandSection';

const simpleInputHandle = vi.hoisted(() => ({
  processDroppedFiles: vi.fn(async () => undefined),
  processDroppedFilePaths: vi.fn(async () => undefined),
  insertReferences: vi.fn(),
  appendReferenceToken: vi.fn(),
  insertSlashCommand: vi.fn(),
  setValue: vi.fn(),
  setImages: vi.fn(),
  focus: vi.fn(),
  clearWorkspaceBoundDraft: vi.fn(() => ({
    strippedReferences: 0,
    clearedImages: 0,
  })),
  clearQueryContext: vi.fn(),
      getQueryContext: vi.fn(() => ({})),
  getCurrentValue: vi.fn(() => ''),
  getImages: vi.fn(() => []),
}));

const nativeFileDrop = vi.hoisted(() => ({
  options: undefined as { enabled?: boolean } | undefined,
  zoneId: undefined as string | undefined,
  zoneElement: null as HTMLElement | null,
  zoneDrop: undefined as ((paths: string[]) => void) | undefined,
  registerZone: vi.fn(
    (
      id: string,
      element: HTMLElement | null,
      onDrop: (paths: string[]) => void,
    ) => {
      nativeFileDrop.zoneId = id;
      nativeFileDrop.zoneElement = element;
      nativeFileDrop.zoneDrop = onDrop;
    },
  ),
  unregisterZone: vi.fn(),
}));

const taskCenterMock = vi.hoisted(() => ({ available: false }));
const capturedRuntimeControl = vi.hoisted(() => ({
  current: undefined as ModelPickerRuntimeControl | undefined,
}));

vi.mock('@/components/SimpleChatInput', () => ({
  default: forwardRef<
    SimpleChatInputHandle,
    {
      active?: boolean;
      onSlashAction?: (name: string) => void;
      showBuiltinSdkSlashCommands?: boolean;
      contextHeader?: ReactNode;
      toolbarSuffix?: ReactNode;
      runtimeControl?: ModelPickerRuntimeControl;
    }
  >(function SimpleChatInputMock(
    { active, onSlashAction, showBuiltinSdkSlashCommands, contextHeader, toolbarSuffix, runtimeControl },
    _ref,
  ) {
    useEffect(() => {
      capturedRuntimeControl.current = runtimeControl;
    }, [runtimeControl]);
    useImperativeHandle(_ref, () => simpleInputHandle, []);
    return (
      <div
        data-testid="launcher-input"
        data-active={String(active)}
        data-show-builtin-sdk-commands={String(showBuiltinSdkSlashCommands)}
        data-has-runtime-control={String(Boolean(runtimeControl))}
        data-runtime-control-value={runtimeControl?.runtime ?? ''}
      >
        {contextHeader}
        input
        <div data-testid="launcher-toolbar-suffix">{toolbarSuffix}</div>
        <button type="button" onClick={() => onSlashAction?.('goal')}>
          open goal
        </button>
      </div>
    );
  }),
}));

vi.mock('@/hooks/useTauriFileDrop', () => ({
  useTauriFileDrop: (options: { enabled?: boolean }) => {
    nativeFileDrop.options = options;
    return {
      isDragging: false,
      activeZoneId: null,
      registerZone: nativeFileDrop.registerZone,
      unregisterZone: nativeFileDrop.unregisterZone,
    };
  },
}));

vi.mock('@/components/cron/CronTaskSettingsModal', () => ({
  GOAL_SLASH_PRESET: {
    taskKind: 'goal',
    prompt: '',
    intervalMinutes: 30,
    endConditions: { aiCanExit: true },
    runMode: 'single_session',
    notifyEnabled: true,
    schedule: { kind: 'loop' },
    executionTarget: 'current_session',
  },
  default: ({
    isOpen,
    initialConfig,
  }: {
    isOpen: boolean;
    initialConfig?: { taskKind?: string };
  }) =>
    isOpen ? (
      <div
        data-testid="cron-settings"
        data-task-kind={initialConfig?.taskKind}
      />
    ) : null,
}));

vi.mock('./LauncherInputContextRow', () => ({
  default: () => <div data-testid="launcher-context-row">context row</div>,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/api/taskCenter', () => ({
  taskCenterAvailable: () => taskCenterMock.available,
}));

const project: Project = {
  id: 'project-1',
  name: 'Project',
  path: '/Users/zhihu/project',
  providerId: null,
  permissionMode: null,
};

function renderBrandSection(
  overrides: Partial<ComponentProps<typeof BrandSection>> = {},
  themeId?: string,
) {
  const content = (
    <BrandSection
      projects={[project]}
      selectedProject={project}
      onSelectWorkspace={vi.fn()}
      onAddFolder={vi.fn()}
      onSend={vi.fn()}
      isActive={true}
      providers={[]}
      apiKeys={{}}
      providerVerifyStatus={{}}
      {...overrides}
    />
  );
  const view = render(
    <ThemeRuntimeProvider
      registry={new ThemeRegistry([agenTeamDefaultTheme, syntheticTheme])}
      selection={{
        themeId: themeId ?? 'agenteam-default',
        appearanceMode: 'light',
      }}
    >
      {content}
    </ThemeRuntimeProvider>,
  );
  return view;
}

describe('BrandSection', () => {
  beforeEach(() => {
    simpleInputHandle.processDroppedFiles.mockClear();
    simpleInputHandle.processDroppedFilePaths.mockClear();
    nativeFileDrop.options = undefined;
    nativeFileDrop.zoneId = undefined;
    nativeFileDrop.zoneElement = null;
    nativeFileDrop.zoneDrop = undefined;
    nativeFileDrop.registerZone.mockClear();
    nativeFileDrop.unregisterZone.mockClear();
    taskCenterMock.available = false;
    capturedRuntimeControl.current = undefined;
  });

  it('routes native file paths dropped on the task input to the existing input import pipeline', () => {
    renderBrandSection({ isActive: true });

    const input = screen.getByTestId('launcher-input');
    expect(nativeFileDrop.options?.enabled).toBe(true);
    expect(nativeFileDrop.zoneId).toBe('launcher-input');
    expect(nativeFileDrop.zoneElement).toBe(input.parentElement);

    nativeFileDrop.zoneDrop?.(['/tmp/report.pdf']);

    expect(simpleInputHandle.processDroppedFilePaths).toHaveBeenCalledWith([
      '/tmp/report.pdf',
    ]);
  });

  it('routes browser file drops to the existing File import pipeline', () => {
    renderBrandSection({ isActive: true });
    const file = new File(['report'], 'report.pdf', {
      type: 'application/pdf',
    });

    fireEvent.drop(screen.getByTestId('launcher-input'), {
      dataTransfer: { files: [file] },
    });

    expect(simpleInputHandle.processDroppedFiles).toHaveBeenCalledWith([file]);
  });

  it('gates both native and browser file drops when the Launcher tab is inactive', () => {
    renderBrandSection({ isActive: false });
    const input = screen.getByTestId('launcher-input');
    const file = new File(['report'], 'report.pdf', {
      type: 'application/pdf',
    });

    expect(nativeFileDrop.options?.enabled).toBe(false);
    expect(input).toHaveAttribute('data-active', 'false');
    fireEvent.drop(input, { dataTransfer: { files: [file] } });

    expect(simpleInputHandle.processDroppedFiles).not.toHaveBeenCalled();
  });

  it('has no 对话 / 团队 switch; the team office lives on its own page', () => {
    taskCenterMock.available = true;
    renderBrandSection({ isActive: true });

    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(团队|Team)$/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('launcher-input')).toHaveAttribute('data-active', 'true');
  });

  it('passes runtimeControl into the model picker instead of rendering a standalone toolbar runtime button', () => {
    const onRuntimeChange = vi.fn();
    const onRuntimeDetectAgain = vi.fn();
    const runtimeDetections = {
      builtin: { installed: true },
      dsh: { installed: false }, antigravity: { installed: false },
      'claude-code': { installed: false },
      codex: { installed: false },
    };
    const { unmount } = renderBrandSection({
      runtimeSelectorAvailable: true,
      activeRuntime: 'builtin',
      savedRuntime: 'builtin',
      runtimeDetections,
      onRuntimeDetectAgain,
      onRuntimeChange,
    });

    expect(screen.getByTestId('launcher-toolbar-suffix')).toBeEmptyDOMElement();
    expect(screen.getByTestId('launcher-input')).toHaveAttribute('data-has-runtime-control', 'true');
    expect(screen.getByTestId('launcher-input')).toHaveAttribute('data-runtime-control-value', 'builtin');
    expect(capturedRuntimeControl.current).toMatchObject({
      runtime: 'builtin',
      savedRuntime: 'builtin',
      runtimeDetections,
      onRuntimeDetectAgain,
      onRuntimeChange,
    });
    unmount();

    renderBrandSection({ runtimeSelectorAvailable: false, activeRuntime: 'builtin', runtimeDetections });
    expect(screen.getByTestId('launcher-toolbar-suffix')).toBeEmptyDOMElement();
    expect(screen.getByTestId('launcher-input')).toHaveAttribute('data-has-runtime-control', 'false');
    expect(capturedRuntimeControl.current).toBeUndefined();
  });

  it('renders the project context inside the composer, not as a row below it', () => {
    const { container } = renderBrandSection();

    expect(screen.getByTestId('launcher-input')).toContainElement(
      screen.getByTestId('launcher-context-row'),
    );
    expect(container.querySelector('.launcher-below-input-stack')).toBeNull();
    expect(screen.queryByRole('button', { name: /配置模型供应商/ })).not.toBeInTheDocument();
  });

  it('opens the Goal preset from the launcher slash action', () => {
    renderBrandSection();

    fireEvent.click(screen.getByRole('button', { name: 'open goal' }));

    expect(screen.getByTestId('cron-settings')).toHaveAttribute(
      'data-task-kind',
      'goal',
    );
  });

  it.each([
    {
      name: 'Managed Codex provider',
      props: {
        provider: {
          ...MANAGED_CODEX_PROVIDER,
          primaryModel: 'gpt-5.6-sol',
          models: [
            {
              model: 'gpt-5.6-sol',
              modelName: 'GPT-5.6-Sol',
              modelSeries: 'codex',
            },
          ],
        },
      },
      expected: 'false',
    },
    {
      name: 'system CLI runtime',
      props: { runtime: 'claude-code' as const },
      expected: 'false',
    },
    {
      name: 'builtin execution',
      props: {},
      expected: 'true',
    },
  ])('projects Claude SDK slash commands for $name', ({ props, expected }) => {
    renderBrandSection(props);

    expect(screen.getByTestId('launcher-input')).toHaveAttribute(
      'data-show-builtin-sdk-commands',
      expected,
    );
  });

  it('shows no provider CTA in English either', async () => {
    await i18n.changeLanguage('en-US');

    renderBrandSection();

    expect(screen.queryByText(/One step to start your AI journey/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Configure a model provider/ })).not.toBeInTheDocument();
  });

  it('renders product name and localized slogan from the resolved Theme Hero', () => {
    const { container } = renderBrandSection({}, syntheticTheme.id);

    expect(
      screen.getByRole('heading', { name: 'Synthetic Agents' }),
    ).toBeInTheDocument();
    expect(screen.getByText('合成主题标记')).toBeInTheDocument();
    expect(
      container.querySelector('[data-theme-hero="synthetic-test-theme"]'),
    ).not.toBeNull();
  });
});
