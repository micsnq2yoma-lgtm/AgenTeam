import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_THEME_ID,
  type AppearanceMode,
  type ThemeId,
} from './theme';

/** Default theme for brand-new installations entering first-run onboarding. */
export const FIRST_RUN_THEME_ID: ThemeId = 'agenteam-light';

/** Default appearance mode for brand-new installations entering first-run onboarding. */
export const FIRST_RUN_APPEARANCE_MODE: AppearanceMode = 'light';

/**
 * Keys that startup maintenance may write automatically before a fresh user
 * finishes first-run onboarding. Their presence alone must not reclassify a
 * brand-new install as an upgrading existing user.
 */
const SYSTEM_BOOTSTRAP_CONFIG_KEYS = new Set<string>([
  'managedCodexProviderDevGate',
  'showDevTools',
  'themeOnboardingCompleted',
]);

// The sidecar can migrate runtime preferences before the renderer seeds
// onboarding. Only the exact empty v1 migration (including theme normalization)
// is bootstrap data. A real agent, changed preference or extra key is history.
const EMPTY_MIGRATION_KEYS = new Set([
  ...SYSTEM_BOOTSTRAP_CONFIG_KEYS,
  'agentRuntimePreferenceSchemaVersion', 'agents', 'themeId', 'appearanceMode', 'themeSelectionExplicit',
]);

function isEmptyRuntimeMigration(raw: Record<string, unknown>): boolean {
  return raw.agentRuntimePreferenceSchemaVersion === 1
    && Array.isArray(raw.agents) && raw.agents.length === 0
    && raw.themeId === DEFAULT_THEME_ID
    && raw.appearanceMode === DEFAULT_APPEARANCE_MODE
    && raw.themeSelectionExplicit === false
    && Object.keys(raw).every(key => EMPTY_MIGRATION_KEYS.has(key));
}

export interface LoadedThemeOnboardingState {
  isFreshInstall: boolean;
  themeOnboardingCompleted: boolean;
  defaultThemeId: ThemeId;
  defaultAppearanceMode: AppearanceMode;
}

/**
 * Distinguish an upgrading existing user from a brand-new installation before
 * merging `DEFAULT_CONFIG`.
 */
export function hasExistingUserConfig(
  rawConfig: Record<string, unknown> | null | undefined,
  existingProjectCount = 0,
): boolean {
  if (existingProjectCount > 0) return true;
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return false;
  }
  if (rawConfig.themeOnboardingCompleted === false) {
    return false;
  }
  if (rawConfig.themeOnboardingCompleted === true) {
    return true;
  }
  if (isEmptyRuntimeMigration(rawConfig)) return false;
  return Object.keys(rawConfig).some((key) => !SYSTEM_BOOTSTRAP_CONFIG_KEYS.has(key));
}

/**
 * Resolve first-run onboarding state and fallback defaults from raw disk config
 * (before `DEFAULT_CONFIG` is merged).
 *
 * - Brand-new install: show onboarding modal and default to `agenteam-light` + `light`.
 * - Upgrading existing user: silently mark `themeOnboardingCompleted: true` and
 *   preserve legacy `DEFAULT_THEME_ID` / `DEFAULT_APPEARANCE_MODE` untouched.
 */
export function resolveLoadedThemeOnboardingState(
  rawConfig: Record<string, unknown> | null | undefined,
  existingProjectCount = 0,
): LoadedThemeOnboardingState {
  if (rawConfig && rawConfig.themeOnboardingCompleted === true) {
    return {
      isFreshInstall: false,
      themeOnboardingCompleted: true,
      defaultThemeId: DEFAULT_THEME_ID,
      defaultAppearanceMode: DEFAULT_APPEARANCE_MODE,
    };
  }

  if (hasExistingUserConfig(rawConfig, existingProjectCount)) {
    return {
      isFreshInstall: false,
      themeOnboardingCompleted: true,
      defaultThemeId: DEFAULT_THEME_ID,
      defaultAppearanceMode: DEFAULT_APPEARANCE_MODE,
    };
  }

  return {
    isFreshInstall: true,
    themeOnboardingCompleted: false,
    defaultThemeId: FIRST_RUN_THEME_ID,
    defaultAppearanceMode: FIRST_RUN_APPEARANCE_MODE,
  };
}

/**
 * Only show the first-run theme onboarding modal when disk loading explicitly
 * determined a brand-new install (`themeOnboardingCompleted === false`).
 * In-memory `DEFAULT_CONFIG` leaves it `undefined` so tests and pre-load frames
 * are never blocked.
 */
export function shouldShowFirstRunThemeOnboarding(config: {
  themeOnboardingCompleted?: boolean;
}): boolean {
  return config.themeOnboardingCompleted === false;
}
