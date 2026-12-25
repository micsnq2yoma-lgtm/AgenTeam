import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const settingsDir = resolve(__dirname);
const settingsPageCssPath = resolve(settingsDir, 'SettingsPage.tsx');
const externalCliPath = resolve(settingsDir, 'sections/ExternalCliSettingsSection.tsx');
const agentNetworkPath = resolve(settingsDir, 'sections/AgentNetworkSettingsSection.tsx');
const meetingPagePath = resolve(__dirname, '../../features/meeting/MeetingPage.tsx');

describe('BUG-017 Settings 7-tab horizontal alignment baseline contract', () => {
  it('uses one unified max-w-5xl px-8 horizontal alignment baseline across all 7 settings sections', () => {
    const settingsPage = readFileSync(settingsPageCssPath, 'utf8');
    const externalCli = readFileSync(externalCliPath, 'utf8');
    const agentNetwork = readFileSync(agentNetworkPath, 'utf8');

    // Usage stats, providers, and general/proxy/about wrappers in SettingsPage must share max-w-5xl px-8
    expect(settingsPage).not.toContain('mx-auto max-w-xl px-8 py-8');
    expect(settingsPage).not.toContain('mx-auto max-w-4xl px-8 py-8');
    expect(settingsPage).toContain('data-settings-content-container');

    // ExternalCliSettingsSection and AgentNetworkSettingsSection must share the same max-w-5xl px-8 baseline
    expect(externalCli).not.toContain('mx-auto max-w-3xl');
    expect(externalCli).toContain('mx-auto max-w-5xl');
    expect(agentNetwork).toContain('mx-auto max-w-5xl');
  });
});

describe('BUG-005 Meeting page canonical model display name contract', () => {
  it('formats global default and team fallback model labels via shared modelDisplayName helpers instead of raw model IDs', () => {
    const meetingPage = readFileSync(meetingPagePath, 'utf8');
    expect(meetingPage).toContain('resolveProviderModelDisplayName');
    expect(meetingPage).toContain('formatFallbackModelDisplayName');
    expect(meetingPage).not.toContain("label: globalModelRecord?.modelName || globalModelId || '跟随全局'");
  });
});
