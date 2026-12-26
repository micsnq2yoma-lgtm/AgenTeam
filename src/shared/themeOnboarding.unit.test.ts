import { describe, expect, it } from 'vitest';

import {
  FIRST_RUN_APPEARANCE_MODE,
  FIRST_RUN_THEME_ID,
  hasExistingUserConfig,
  resolveLoadedThemeOnboardingState,
  shouldShowFirstRunThemeOnboarding,
} from './themeOnboarding';
import { DEFAULT_APPEARANCE_MODE, DEFAULT_THEME_ID } from './theme';

describe('themeOnboarding first-run vs existing-user detection', () => {
  it('treats a fresh install (no config.json on disk and no projects) as awaiting onboarding with AgenTeam Light + light', () => {
    expect(hasExistingUserConfig(null, 0)).toBe(false);
    expect(hasExistingUserConfig(undefined, 0)).toBe(false);

    const state = resolveLoadedThemeOnboardingState(null, 0);
    expect(state).toEqual({
      isFreshInstall: true,
      themeOnboardingCompleted: false,
      defaultThemeId: FIRST_RUN_THEME_ID,
      defaultAppearanceMode: FIRST_RUN_APPEARANCE_MODE,
    });
    expect(FIRST_RUN_THEME_ID).toBe('agenteam-light');
    expect(FIRST_RUN_APPEARANCE_MODE).toBe('light');
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: state.themeOnboardingCompleted })).toBe(true);
  });

  it('silently skips onboarding for upgrading users with an existing config.json even without themeOnboardingCompleted or explicit themeId', () => {
    // Typical pre-v0.9.3 config.json: no themeOnboardingCompleted, no explicit themeId (used old Warm default)
    const legacyConfig = {
      defaultProviderId: 'anthropic',
      uiLanguage: 'zh-CN',
    };
    expect(hasExistingUserConfig(legacyConfig, 0)).toBe(true);

    const state = resolveLoadedThemeOnboardingState(legacyConfig, 0);
    expect(state.isFreshInstall).toBe(false);
    expect(state.themeOnboardingCompleted).toBe(true);
    // Must NOT override legacy default theme to Light
    expect(state.defaultThemeId).toBe(DEFAULT_THEME_ID);
    expect(state.defaultAppearanceMode).toBe(DEFAULT_APPEARANCE_MODE);
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: state.themeOnboardingCompleted })).toBe(false);
  });

  it('silently skips onboarding when existing projects already exist even if config.json was absent', () => {
    expect(hasExistingUserConfig(null, 2)).toBe(true);
    const state = resolveLoadedThemeOnboardingState(null, 2);
    expect(state.isFreshInstall).toBe(false);
    expect(state.themeOnboardingCompleted).toBe(true);
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: state.themeOnboardingCompleted })).toBe(false);
  });

  it('keeps onboarding active if startup maintenance wrote system bootstrap keys before the user finished onboarding', () => {
    const partialFreshConfig = {
      managedCodexProviderDevGate: true,
      themeOnboardingCompleted: false,
    };
    expect(hasExistingUserConfig(partialFreshConfig, 0)).toBe(false);
    const state = resolveLoadedThemeOnboardingState(partialFreshConfig, 0);
    expect(state.isFreshInstall).toBe(true);
    expect(state.themeOnboardingCompleted).toBe(false);
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: state.themeOnboardingCompleted })).toBe(true);
  });

  it('never shows onboarding once themeOnboardingCompleted is true or unset in default in-memory config', () => {
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: true })).toBe(false);
    expect(shouldShowFirstRunThemeOnboarding({ themeOnboardingCompleted: undefined })).toBe(false);
    expect(shouldShowFirstRunThemeOnboarding({})).toBe(false);
  });
});

describe('runtime preference migration on empty disk', () => {
  const seed = {
    agents: [], agentRuntimePreferenceSchemaVersion: 1,
    themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE, themeSelectionExplicit: false,
  };

  it('recognizes only the empty migration signature without user history', () => {
    expect(hasExistingUserConfig(seed)).toBe(false);
    expect(hasExistingUserConfig({ ...seed, managedCodexProviderDevGate: true })).toBe(false);
    expect(hasExistingUserConfig(seed, 1)).toBe(true);
  });

  it.each([
    { agents: [{ id: 'employee' }] }, { agentRuntimePreferenceSchemaVersion: 2 },
    { themeSelectionExplicit: true }, { themeOnboardingCompleted: true },
    { uiLanguage: 'en-US' }, { providerApiKeys: {} }, { themeId: 'custom' }, { appearanceMode: 'dark' },
  ])('preserves upgrade evidence %o', extra => {
    expect(hasExistingUserConfig({ ...seed, ...extra })).toBe(true);
  });
});
