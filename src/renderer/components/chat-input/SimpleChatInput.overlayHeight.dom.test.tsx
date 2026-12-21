import { useState } from 'react';
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_THEME_ID,
  ThemeRuntimeProvider,
} from '@/theme';
import ScrollToBottomButton from '@/components/chat/ScrollToBottomButton';
import SimpleChatInput from '../SimpleChatInput';
import { ToastProvider } from '../Toast';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  fetchUnifiedPlugins: vi.fn(),
  service: {
    isAvailable: true,
    importBase64Files: vi.fn(),
    copyPaths: vi.fn(),
    addGitignore: vi.fn(),
    prepareUserImageAttachments: vi.fn(),
    searchFiles: vi.fn(),
    searchFilesPage: vi.fn(),
    listSlashCommands: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@/api/unifiedPlugins', () => ({ fetchUnifiedPlugins: mocks.fetchUnifiedPlugins }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    managedCodexModelCatalogStatus: 'ready',
  }),
}));
vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => mocks.service,
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    providers: [],
    apiKeys: {},
    providerVerifyStatus: {},
    refreshConfig: vi.fn(),
    patchProject: vi.fn(),
  }),
}));

function makeRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 768,
    width: 768,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('SimpleChatInput overlay vs composer height separation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('anchors ScrollToBottomButton to composer height instead of total overlay height when QueuedMessagesPanel is tall', async () => {
    const overlayHeights: number[] = [];
    const composerHeights: number[] = [];

    // Mock geometry: viewport bottom = 900.
    // Total overlay (including 4-item QueuedMessagesPanel + AgentStatusPanel): top=520, bottom=900, height=380.
    // Composer container alone (with 16px bottom padding on root): top=744, bottom=884, height=140 -> 900 - 744 = 156px.
    const originalGetBCR = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-composer-container')) {
        return makeRect(744, 140);
      }
      if (this.querySelector('[data-composer-container]')) {
        return makeRect(520, 380);
      }
      return originalGetBCR.call(this);
    });

    function Harness() {
      const [composerHeight, setComposerHeight] = useState(176);
      return (
        <ThemeRuntimeProvider
          selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
        >
          <ToastProvider>
            <ImagePreviewProvider>
              <SimpleChatInput
                onSend={vi.fn()}
                onStop={vi.fn()}
                isLoading
                queuedMessages={[
                  { queueId: 'q-1', text: '排队任务 1', timestamp: 1 },
                  { queueId: 'q-2', text: '排队任务 2', timestamp: 2 },
                  { queueId: 'q-3', text: '排队任务 3', timestamp: 3 },
                  { queueId: 'q-4', text: '排队任务 4', timestamp: 4 },
                ]}
                agentStatusSlot={<div data-testid="agent-status">Running 3 tasks</div>}
                onOverlayHeightChange={(h) => overlayHeights.push(h)}
                onComposerHeightChange={(h) => {
                  composerHeights.push(h);
                  setComposerHeight(Math.ceil(h));
                }}
              />
              <ScrollToBottomButton
                visible
                bottomOffsetPx={composerHeight + 12}
                onClick={vi.fn()}
              />
            </ImagePreviewProvider>
          </ToastProvider>
        </ThemeRuntimeProvider>
      );
    }

    const { container } = render(<Harness />);

    await waitFor(() => {
      expect(overlayHeights).toContain(380);
      expect(composerHeights).toContain(156);
    });

    const scrollBtnContainer = container.querySelector<HTMLElement>('[data-scroll-to-bottom-container]');
    expect(scrollBtnContainer).not.toBeNull();
    // Anchored at 156 + 12 = 168px (directly above composer), NOT 380 + 12 = 392px (middle of chat)
    expect(scrollBtnContainer?.style.bottom).toBe('168px');
  });
});
