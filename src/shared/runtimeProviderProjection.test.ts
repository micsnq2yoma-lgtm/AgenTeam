import { describe, expect, it } from 'vitest';

import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID, PRESET_PROVIDERS } from './config-types';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from './executionTarget';
import { ALWAYS_HIDDEN_PROVIDER_IDS, platformHiddenProviderIds } from './runtimeProviderProjection';

describe('Antigravity CLIProxy compliance guardrail', () => {
  it('permanently keeps antigravity-sub inside ALWAYS_HIDDEN_PROVIDER_IDS on every platform', () => {
    expect(ALWAYS_HIDDEN_PROVIDER_IDS).toContain('antigravity-sub');
    expect(ALWAYS_HIDDEN_PROVIDER_IDS).toContain(ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);

    for (const platform of ['darwin', 'darwin-arm64', 'win32', 'windows-x64', 'linux', 'linux-x64', 'freebsd']) {
      expect(platformHiddenProviderIds(platform)).toContain('antigravity-sub');
    }
  });

  it('never exposes antigravity-sub when filtering preset providers on any platform', () => {
    for (const platform of ['darwin-arm64', 'windows-x64', 'linux-x64']) {
      const hidden = platformHiddenProviderIds(platform);
      const visibleIds = PRESET_PROVIDERS
        .filter(provider => !hidden.includes(provider.id))
        .map(provider => provider.id);
      expect(visibleIds).not.toContain('antigravity-sub');
    }
  });

  it('keeps the compliant local official agy provider ID separate from the banned reverse-proxy ID', () => {
    expect(ANTIGRAVITY_CLI_PROVIDER_ID).not.toBe(ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);
    expect(ALWAYS_HIDDEN_PROVIDER_IDS as readonly string[]).not.toContain(ANTIGRAVITY_CLI_PROVIDER_ID);
  });
});
