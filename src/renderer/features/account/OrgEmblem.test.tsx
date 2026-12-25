// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatModelPickerPopover } from '@/components/chat-input/ChatModelPickerPopover';
import { GroupedModelList } from '@/components/GroupedModelList';
import type { HubAccountStatus, HubTeamView } from '@/config/services/hubAccountService';
import type { Provider } from '@/config/types';
import { OrgPluginsSection } from '@/features/plugins/OrgPluginsSection';
import { i18n } from '@/i18n';
import { OrgLlmProviderCard } from '@/pages/settings/components/OrgLlmProviderCard';

import {
  __resetAccountStoreForTest,
  accountActions,
  getAccountSnapshot,
  ORG_ICON_REVALIDATE_MIN_INTERVAL_MS,
} from './accountStore';
import { ExpiredOrganizations } from './ExpiredOrganization';
import { hasExplicitOrgIcon, ORG_ICON_PRESETS, OrgEmblem } from './OrgEmblem';

const mocks = vi.hoisted(() => ({
  accountStatus: null as HubAccountStatus | null,
  orgIcons: {} as Record<string, string>,
  getHubAccountStatus: vi.fn(),
  getHubSkillsState: vi.fn(),
  syncHubSkills: vi.fn(),
  getHubOrgIcon: vi.fn(),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => true,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/config/services/hubAccountService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/services/hubAccountService')>();
  return {
    ...actual,
    getHubAccountStatus: (...args: unknown[]) => mocks.getHubAccountStatus(...args),
    getHubSkillsState: (...args: unknown[]) => mocks.getHubSkillsState(...args),
    syncHubSkills: (...args: unknown[]) => mocks.syncHubSkills(...args),
    getHubOrgIcon: (...args: unknown[]) => mocks.getHubOrgIcon(...args),
  };
});

vi.mock('./useAccount', () => ({
  useAccount: () => ({
    loadState: 'ready',
    status: mocks.accountStatus,
    avatarUrl: null,
    orgIcons: mocks.orgIcons,
  }),
}));

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_SHA = 'a'.repeat(64);

function makeTeam(overrides: Partial<HubTeamView> = {}): HubTeamView {
  return {
    id: 'team-eent',
    slug: 'eentmzk',
    name: 'EENT 麻醉科',
    role: 'member',
    joinedAt: '2026-12-06T00:00:00Z',
    iconMode: 'preset',
    iconPreset: 'hospital',
    iconSha256: null,
    iconContentType: null,
    ...overrides,
  };
}

function makeOrgProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    vendor: 'DeepSeek',
    cloudProvider: '组织',
    type: 'api',
    primaryModel: 'deepseek-chat',
    isBuiltin: false,
    config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
    authType: 'api_key',
    apiProtocol: 'anthropic',
    models: [{ model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' }],
    managedBy: 'hub-org-llm',
    orgSlug: 'eentmzk',
    teamId: 'team-eent',
    iconMode: 'preset',
    iconPreset: 'hospital',
    iconSha256: null,
    iconContentType: null,
    ...overrides,
  };
}

describe('OrgEmblem & 4-slot integration (ISS-029 7A)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    vi.clearAllMocks();
    mocks.accountStatus = null;
    mocks.orgIcons = {};
    mocks.getHubOrgIcon.mockResolvedValue(null);
    mocks.getHubSkillsState.mockResolvedValue({
      trustedKeys: true,
      checkedAt: Date.now(),
      skills: [],
      lastError: null,
    });
    mocks.syncHubSkills.mockResolvedValue({
      trustedKeys: true,
      checkedAt: Date.now(),
      skills: [],
      lastError: null,
    });
  });

  it('renders uploaded raster PNG/WebP data URL, rejects SVG and external URLs, and falls back on image error', () => {
    const { container, rerender } = render(
      <OrgEmblem
        name="EENT 麻醉科"
        slug="eentmzk"
        teamId="team-eent"
        iconMode="uploaded"
        iconSha256={SAMPLE_SHA}
        iconUrl={SAMPLE_PNG_DATA_URL}
      />,
    );
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe(SAMPLE_PNG_DATA_URL);
    expect(container.querySelector('[data-org-emblem]')).toHaveAttribute(
      'data-org-emblem-mode',
      'uploaded',
    );

    // Image load error falls back gracefully
    fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-org-emblem]')).toHaveAttribute(
      'data-org-emblem-mode',
      'fallback',
    );

    // SVG data URL must be rejected
    rerender(
      <OrgEmblem
        name="EENT 麻醉科"
        slug="eentmzk"
        teamId="team-eent"
        iconMode="uploaded"
        iconSha256={SAMPLE_SHA}
        iconUrl="data:image/svg+xml;base64,PHN2Zy8+"
      />,
    );
    expect(container.querySelector('img')).toBeNull();

    // Public remote URL must be rejected
    rerender(
      <OrgEmblem
        name="EENT 麻醉科"
        slug="eentmzk"
        teamId="team-eent"
        iconMode="uploaded"
        iconSha256={SAMPLE_SHA}
        iconUrl="https://cdn.example.com/icon.png"
      />,
    );
    expect(container.querySelector('img')).toBeNull();
  });

  it('renders all 11 official preset icons and falls back for unknown presets', () => {
    expect(ORG_ICON_PRESETS).toEqual([
      'agenteam',
      'building',
      'hospital',
      'flask',
      'graduation',
      'briefcase',
      'shield',
      'globe',
      'cpu',
      'stethoscope',
      'sparkles',
    ]);

    for (const preset of ORG_ICON_PRESETS) {
      const { container, unmount } = render(
        <OrgEmblem name="Test Org" slug="test" iconMode="preset" iconPreset={preset} />,
      );
      const root = container.querySelector('[data-org-emblem]') as HTMLElement;
      expect(root).toHaveAttribute('data-org-emblem-mode', 'preset');
      expect(root).toHaveAttribute('data-org-icon-preset', preset);
      expect(root.querySelector('svg.app-icon')).not.toBeNull();
      unmount();
    }

    const { container } = render(
      <OrgEmblem name="Test Org" slug="test" iconMode="preset" iconPreset="not-a-preset" />,
    );
    expect(container.querySelector('[data-org-emblem]')).toHaveAttribute(
      'data-org-emblem-mode',
      'fallback',
    );
  });

  it('renders agenteam official preset as a transparent frameless brand mark without background fill', () => {
    expect(hasExplicitOrgIcon('preset', 'agenteam')).toBe(true);
    expect(hasExplicitOrgIcon('preset', ' AgenTeam ')).toBe(true);

    const { container, rerender } = render(
      <OrgEmblem name="AgenTeam" slug="agenteam" iconMode="preset" iconPreset="agenteam" size="sm" />,
    );
    const root = container.querySelector('[data-org-emblem]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root).toHaveAttribute('data-org-emblem-mode', 'preset');
    expect(root).toHaveAttribute('data-org-icon-preset', 'agenteam');
    expect(root).toHaveAttribute('data-org-emblem-frameless', 'true');
    expect(root.style.backgroundImage).toBe('');
    expect(root.className).not.toContain('bg-[var(--paper-inset)]');
    expect(root.className).not.toContain('shadow-xs');
    expect(root.querySelector('svg.app-icon-agenteam-brand-mark')).not.toBeNull();
    expect(root.textContent).not.toContain('AG');

    rerender(
      <OrgEmblem name="AgenTeam" slug="agenteam" iconMode="preset" iconPreset="agenteam" size="sm" muted />,
    );
    const mutedRoot = container.querySelector('[data-org-emblem]') as HTMLElement;
    expect(mutedRoot).toHaveAttribute('data-org-emblem-frameless', 'true');
    expect(mutedRoot).toHaveAttribute('data-org-emblem-muted', 'true');
    expect(mutedRoot.style.backgroundImage).toBe('');
    expect(mutedRoot.className).toContain('grayscale');
  });

  it('renders OrgEmblem in Plugins Hub organization filter pills (slot 2)', async () => {
    const team = makeTeam({ iconMode: 'preset', iconPreset: 'stethoscope' });
    const status: HubAccountStatus = {
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'u-1',
      deviceId: 'd-1',
      identities: [],
      displayName: 'Dr. Lu',
      avatarSha256: null,
      generation: 1,
      teams: [team],
    };
    mocks.accountStatus = status;
    mocks.getHubAccountStatus.mockResolvedValue(status);

    const { container } = render(<OrgPluginsSection />);

    await waitFor(() => {
      expect(container.querySelector('[data-org-filter="team-eent"]')).not.toBeNull();
    });
    const pill = container.querySelector('[data-org-filter="team-eent"]') as HTMLElement;
    const emblem = pill.querySelector('[data-org-emblem]') as HTMLElement;
    expect(emblem).not.toBeNull();
    expect(emblem).toHaveAttribute('data-org-emblem-mode', 'preset');
    expect(emblem).toHaveAttribute('data-org-icon-preset', 'stethoscope');
  });

  it('renders OrgEmblem on OrgLlmProviderCard and ExpiredOrganizations placeholder cards (slot 3)', () => {
    const team = makeTeam({ iconMode: 'preset', iconPreset: 'hospital' });
    mocks.accountStatus = {
      baseUrl: 'https://api.agenteamhub.com',
      state: 'needsRelogin',
      userId: 'u-1',
      deviceId: 'd-1',
      identities: [],
      displayName: 'Dr. Lu',
      avatarSha256: null,
      generation: 2,
      teams: [team],
    };

    const { container: cardContainer } = render(
      <OrgLlmProviderCard provider={makeOrgProvider({ iconMode: 'preset', iconPreset: 'hospital' })} />,
    );
    const cardEmblem = cardContainer.querySelector('[data-org-emblem]') as HTMLElement;
    expect(cardEmblem).not.toBeNull();
    expect(cardEmblem).toHaveAttribute('data-org-emblem-mode', 'preset');
    expect(cardEmblem).toHaveAttribute('data-org-icon-preset', 'hospital');

    const { container: expiredContainer } = render(<ExpiredOrganizations />);
    const expiredEmblem = expiredContainer.querySelector('[data-org-emblem]') as HTMLElement;
    expect(expiredEmblem).not.toBeNull();
    expect(expiredEmblem).toHaveAttribute('data-org-emblem-mode', 'preset');
    expect(expiredEmblem).toHaveAttribute('data-org-emblem-muted', 'true');
  });

  it('renders OrgEmblem in GroupedModelList and ChatModelPickerPopover left rail including expired org group (slot 4)', () => {
    const team = makeTeam({ iconMode: 'preset', iconPreset: 'flask' });
    mocks.accountStatus = {
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'u-1',
      deviceId: 'd-1',
      identities: [],
      displayName: 'Dr. Lu',
      avatarSha256: null,
      generation: 1,
      teams: [team],
    };

    const groups = [
      {
        id: 'org:eentmzk',
        name: 'EENT 麻醉科',
        iconVendorHint: 'deepseek',
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            groupId: 'org:eentmzk',
            groupName: 'EENT 麻醉科',
            select: vi.fn(),
            effortChoices: null,
          },
        ],
      },
    ];

    const { container: groupedContainer, rerender: rerenderGrouped } = render(
      <GroupedModelList groups={groups} selectedGroupId="org:eentmzk" onDismiss={vi.fn()} />,
    );
    const groupedEmblem = groupedContainer.querySelector('[data-org-emblem]') as HTMLElement;
    expect(groupedEmblem).not.toBeNull();
    expect(groupedEmblem).toHaveAttribute('data-org-icon-preset', 'flask');

    const { container: pickerContainer, rerender: rerenderPicker } = render(
      <ChatModelPickerPopover
        open
        anchorRef={createRef<HTMLButtonElement>()}
        onClose={vi.fn()}
        groups={groups}
        selectedGroupId="org:eentmzk"
        selectedModelId="deepseek-chat"
        reasoningEffort="default"
        inlinePreview
      />,
    );
    const railEmblem = pickerContainer.querySelector('[role="toolbar"] [data-org-emblem]') as HTMLElement;
    expect(railEmblem).not.toBeNull();
    expect(railEmblem).toHaveAttribute('data-org-icon-preset', 'flask');

    // Now switch to needsRelogin: expired org placeholder group still renders muted OrgEmblem
    mocks.accountStatus = {
      ...mocks.accountStatus,
      state: 'needsRelogin',
      generation: 2,
    };
    rerenderGrouped(
      <GroupedModelList groups={[]} selectedGroupId="org:eentmzk" onDismiss={vi.fn()} />,
    );
    expect(groupedContainer.querySelector('[data-org-emblem]')).toHaveAttribute(
      'data-org-emblem-muted',
      'true',
    );

    rerenderPicker(
      <ChatModelPickerPopover
        open
        anchorRef={createRef<HTMLButtonElement>()}
        onClose={vi.fn()}
        groups={[]}
        selectedGroupId="org:eentmzk"
        selectedModelId="deepseek-chat"
        reasoningEffort="default"
        inlinePreview
      />,
    );
    const expiredRailEmblem = pickerContainer.querySelector('[role="toolbar"] [data-org-emblem]') as HTMLElement;
    expect(expiredRailEmblem).not.toBeNull();
    expect(expiredRailEmblem).toHaveAttribute('data-org-emblem-muted', 'true');
    expect(screen.getAllByText('EENT 麻醉科').length).toBeGreaterThan(0);
  });

  it('preserves #394 single-model vendor brand mark when org has no explicit icon and falls back to OrgEmblem for multi-model orgs', () => {
    const teamNoIcon = makeTeam({
      iconMode: 'none',
      iconPreset: null,
      iconSha256: null,
    });
    mocks.accountStatus = {
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'u-1',
      deviceId: 'd-1',
      identities: [],
      displayName: 'Dr. Lu',
      avatarSha256: null,
      generation: 1,
      teams: [teamNoIcon],
    };

    // Single-model org without explicit icon keeps DeepSeek brand mark on card & picker rail
    const { container: singleCard } = render(
      <OrgLlmProviderCard
        provider={makeOrgProvider({
          iconMode: 'none',
          iconPreset: null,
          iconSha256: null,
        })}
      />,
    );
    expect(singleCard.querySelector('[data-vendor="deepseek"]')).not.toBeNull();
    expect(singleCard.querySelector('[data-org-emblem]')).toBeNull();

    const singleGroups = [
      {
        id: 'org:eentmzk',
        name: 'EENT 麻醉科',
        iconVendorHint: 'deepseek',
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            groupId: 'org:eentmzk',
            groupName: 'EENT 麻醉科',
            select: vi.fn(),
            effortChoices: null,
          },
        ],
      },
    ];
    const { container: singlePicker } = render(
      <ChatModelPickerPopover
        open
        anchorRef={createRef<HTMLButtonElement>()}
        onClose={vi.fn()}
        groups={singleGroups}
        selectedGroupId="org:eentmzk"
        selectedModelId="deepseek-chat"
        reasoningEffort="default"
        inlinePreview
      />,
    );
    expect(singlePicker.querySelector('[role="toolbar"] [data-vendor="deepseek"]')).not.toBeNull();
    expect(singlePicker.querySelector('[role="toolbar"] [data-org-emblem]')).toBeNull();

    // Multi-model org without explicit icon falls back to OrgEmblem on both card & picker rail
    const { container: multiCard } = render(
      <OrgLlmProviderCard
        provider={makeOrgProvider({
          iconMode: 'none',
          iconPreset: null,
          iconSha256: null,
          models: [
            { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
            { model: 'qwen-max', modelName: 'Qwen Max', modelSeries: 'qwen' },
          ],
        })}
      />,
    );
    expect(multiCard.querySelector('[data-org-emblem]')).not.toBeNull();

    const multiGroups = [
      {
        id: 'org:eentmzk',
        name: 'EENT 麻醉科',
        iconVendorHint: 'generic',
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            groupId: 'org:eentmzk',
            groupName: 'EENT 麻醉科',
            select: vi.fn(),
            effortChoices: null,
          },
          {
            id: 'qwen-max',
            name: 'Qwen Max',
            groupId: 'org:eentmzk',
            groupName: 'EENT 麻醉科',
            select: vi.fn(),
            effortChoices: null,
          },
        ],
      },
    ];
    const { container: multiPicker } = render(
      <ChatModelPickerPopover
        open
        anchorRef={createRef<HTMLButtonElement>()}
        onClose={vi.fn()}
        groups={multiGroups}
        selectedGroupId="org:eentmzk"
        selectedModelId="deepseek-chat"
        reasoningEffort="default"
        inlinePreview
      />,
    );
    expect(multiPicker.querySelector('[role="toolbar"] [data-org-emblem]')).not.toBeNull();
  });

  it('triggers production conditional revalidation (revalidate=true) from accountStore with throttling and offline cache retention', async () => {
    __resetAccountStoreForTest();
    const uploadedTeam = makeTeam({
      iconMode: 'uploaded',
      iconPreset: null,
      iconSha256: SAMPLE_SHA,
      iconContentType: 'image/png',
    });
    const status: HubAccountStatus = {
      baseUrl: 'https://api.agenteamhub.com',
      state: 'signedIn',
      userId: 'u-1',
      deviceId: 'd-1',
      identities: [],
      displayName: 'Dr. Lu',
      avatarSha256: null,
      generation: 1,
      teams: [uploadedTeam],
    };

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    mocks.getHubOrgIcon.mockResolvedValue(SAMPLE_PNG_DATA_URL);

    try {
      accountActions.apply(status);
      await waitFor(() => {
        expect(getAccountSnapshot().orgIcons[`team-eent:${SAMPLE_SHA}`]).toBe(SAMPLE_PNG_DATA_URL);
      });
      expect(mocks.getHubOrgIcon).toHaveBeenCalledTimes(1);
      expect(mocks.getHubOrgIcon).toHaveBeenCalledWith('team-eent', true);

      // Immediate repeated status apply within throttle window must not spam the server
      accountActions.apply(status);
      expect(mocks.getHubOrgIcon).toHaveBeenCalledTimes(1);

      // After throttle interval, refresh triggers conditional revalidation again;
      // a transient network failure keeps the cached data URL intact
      nowSpy.mockReturnValue(1_000_000 + ORG_ICON_REVALIDATE_MIN_INTERVAL_MS + 1);
      mocks.getHubOrgIcon.mockRejectedValueOnce(new Error('offline'));
      accountActions.apply(status);
      await waitFor(() => {
        expect(mocks.getHubOrgIcon).toHaveBeenCalledTimes(2);
      });
      expect(mocks.getHubOrgIcon).toHaveBeenLastCalledWith('team-eent', true);
      expect(getAccountSnapshot().orgIcons[`team-eent:${SAMPLE_SHA}`]).toBe(SAMPLE_PNG_DATA_URL);

      // When revalidation explicitly returns null (e.g. 403/404 or rejected bytes),
      // the stale cached data URL is evicted and subsequent status applies stay throttled
      mocks.getHubOrgIcon.mockResolvedValueOnce(null);
      accountActions.apply(status);
      await waitFor(() => {
        expect(mocks.getHubOrgIcon).toHaveBeenCalledTimes(3);
        expect(getAccountSnapshot().orgIcons[`team-eent:${SAMPLE_SHA}`]).toBeUndefined();
      });
      accountActions.apply(status);
      expect(mocks.getHubOrgIcon).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
      __resetAccountStoreForTest();
    }
  });
});
