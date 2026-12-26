// AppConfig core — load, save, atomicModify, migration, availableProviders, bundledWorkspace, selfAwareness
import { join } from '@tauri-apps/api/path';

import {
    type AppConfig,
    DEFAULT_CONFIG,
    type Project,
    DEFAULT_SYSTEM_PRESET_WORKSPACE_ID,
    getSystemPresetProjectMetadataPatch,
    isDefaultAssistantWorkspacePath,
    isSystemPresetProject,
    normalizeClaudeTranscriptCleanupPeriodDays,
    normalizeUiFontSize,
} from '../types';
export { mergePresetCustomModels } from '../../../shared/config-types';
import {
    isBrowserDevMode,
    withConfigLock,
    withProjectsLock,
    ensureConfigDir,
    getConfigDir,
    CONFIG_FILE,
    safeLoadJson,
    safeWriteJson,
    isLockBusyError,
} from './configStore';
import {
    mockLoadConfig,
    mockSaveConfig,
} from '@/utils/browserMock';
import { migratePlaywrightPresetToBundled, normalizeStringifiedJsonFields, promoteAgentMcpJsonToGlobal } from './configNormalize';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import { type ImBotConfig, DEFAULT_IM_BOT_CONFIG } from '../../../shared/types/im';
import { normalizeUiLanguage, resolveEffectiveLocale } from '../../../shared/i18n';
import { normalizeThemeConfigRecord } from '../../../shared/theme';
import {
    FIRST_RUN_APPEARANCE_MODE,
    FIRST_RUN_THEME_ID,
    hasExistingUserConfig,
    resolveLoadedThemeOnboardingState,
} from '../../../shared/themeOnboarding';
import { purgeRetiredProviders } from '../../../shared/retired-providers';
import { loadProjects } from './projectService';
// Agent migration is triggered from ConfigProvider after both config + projects are loaded
import { isDebugMode } from '@/utils/debug';

// ============= Validation =============

function isValidAppConfig(data: unknown): data is AppConfig {
    return data !== null && typeof data === 'object' && !Array.isArray(data);
}

// Native commands own credentials and network admission. Unrelated Renderer
// settings must never project or overwrite those fields from an old snapshot.
const NATIVE_CONFIG_KEYS = ['externalCliAccess', 'egressRestriction'] as const;

function omitNativeConfig(config: AppConfig): AppConfig {
    const projected = { ...config } as AppConfig & Record<string, unknown>;
    for (const key of NATIVE_CONFIG_KEYS) delete projected[key];
    return projected;
}

// ============= cronNotifications → osNotifications Migration =============
//
// Pre-0.2.14 the master notification toggle was named `cronNotifications`
// but only 1 of 6 trigger sites was actually cron-related (it was a
// decorative toggle that no code path read). 0.2.14 renamed the field to
// `osNotifications` AND made it functional. Without this migration, users
// who deliberately set `cronNotifications: false` would silently get the
// new default (true) — they'd start receiving notifications they expected
// to be off. Mirror the legacy value into the new field so opt-out is
// preserved across the rename.
//
// Idempotent — a `_done` latch suppresses repeat runs after the first
// successful save flushes both fields out of the loaded shape.
let _osNotificationsMigrationDone = false;

export function migrateOsNotificationsField(config: AppConfig): AppConfig {
    if (_osNotificationsMigrationDone) return config;
    // Use a record cast so we can talk about the legacy field that the
    // current AppConfig type no longer declares. Narrowing against the
    // *required* `osNotifications` via `in` would narrow to `never` and
    // break later property access; index-access on the record sidesteps it.
    const raw = config as unknown as Record<string, unknown>;
    const legacy = raw['cronNotifications'];
    const hasNew = 'osNotifications' in raw && typeof raw['osNotifications'] === 'boolean';
    if (typeof legacy === 'boolean' && !hasNew) {
        raw['osNotifications'] = legacy;
        delete raw['cronNotifications'];
        _osNotificationsMigrationDone = true;
        // Cross-review (#0.2.29) — IN-MEMORY ONLY, do NOT fire-and-forget
        // saveAppConfig here. This runs inside loadAppConfig, which
        // atomicModifyConfig calls while holding withConfigLock; a queued save
        // would land AFTER the modifier's write and clobber it with this
        // pre-modifier snapshot. The disk heals on the next real config write
        // (same strategy as the #301 normalizeStringifiedJsonFields below).
        return config;
    }
    // Already had osNotifications (or no legacy field) — strip dead field
    // if present so it can't drift back into the shape on next save.
    if ('cronNotifications' in raw) {
        delete raw['cronNotifications'];
    }
    _osNotificationsMigrationDone = true;
    return config;
}

// ============= IM Bot Migration =============

let _imBotMigrationDone = false;

export function migrateImBotConfig(config: AppConfig): AppConfig {
    if (config.imBotConfig && !config.imBotConfigs && !_imBotMigrationDone) {
        _imBotMigrationDone = true;
        const legacy = config.imBotConfig;
        const migrated: ImBotConfig = {
            ...DEFAULT_IM_BOT_CONFIG,
            ...legacy,
            id: legacy.id || crypto.randomUUID(),
            name: legacy.name || 'Telegram Bot',
            platform: legacy.platform || 'telegram',
            setupCompleted: true,
        };
        config.imBotConfigs = [migrated];
        delete config.imBotConfig;
        // Cross-review (#0.2.29) — IN-MEMORY ONLY (see migrateOsNotificationsField):
        // this also runs inside loadAppConfig, so a fire-and-forget save races
        // atomicModifyConfig's withConfigLock and clobbers the modifier write.
        // Disk heals on the next real config write.
    }
    return config;
}

// ============= liteLLMModelDataRefresh → modelCatalogRefresh Migration =============
//
// The refresh toggle used to gate only the LiteLLM download; it now gates the
// whole model catalog cache (models.dev + LiteLLM, `model_catalog_cache.rs`).
// Mirror an explicit legacy opt-out into the new key so the rename does not
// silently re-enable network fetches. Must run BEFORE the DEFAULT_CONFIG merge
// (which supplies `modelCatalogRefresh: true` and would mask the legacy value).
//
// Stateless and idempotent (no `_done` latch): `atomicModifyConfig` re-loads
// the not-yet-healed disk shape inside its lock, and a latch would let that
// second load skip the mirror and persist the default. IN-MEMORY ONLY for the
// same reason as migrateOsNotificationsField; the disk heals on the next real
// config write, and the Rust reader honours the legacy key until then.
export function migrateModelCatalogRefreshField(config: AppConfig): AppConfig {
    const raw = config as unknown as Record<string, unknown>;
    const legacy = raw['liteLLMModelDataRefresh'];
    if (typeof legacy === 'boolean' && typeof raw['modelCatalogRefresh'] !== 'boolean') {
        raw['modelCatalogRefresh'] = legacy;
    }
    delete raw['liteLLMModelDataRefresh'];
    return config;
}

export function migrateUiFontSizeField(config: AppConfig): AppConfig {
    const raw = config as unknown as Record<string, unknown>;
    const legacy = raw['markdownReadingSize'];
    if (raw['uiFontSize'] === undefined && (legacy === 'large' || legacy === 'standard')) {
        raw['uiFontSize'] = legacy;
    }
    delete raw['markdownReadingSize'];
    return config;
}

function normalizeDeveloperSettings(config: AppConfig): AppConfig {
    config.uiLanguage = normalizeUiLanguage(config.uiLanguage);
    config.uiFontSize = normalizeUiFontSize(config.uiFontSize);
    config.claudeTranscriptCleanupPeriodDays = normalizeClaudeTranscriptCleanupPeriodDays(
        config.claudeTranscriptCleanupPeriodDays,
    );
    return config;
}

export function migrateUiLanguageField(config: AppConfig): AppConfig {
    const raw = config as unknown as Record<string, unknown>;
    if (!('uiLanguage' in raw)) {
        config.uiLanguage = 'zh-CN';
        return config;
    }
    config.uiLanguage = normalizeUiLanguage(raw['uiLanguage']);
    return config;
}

function normalizeLoadedConfig(config: AppConfig): AppConfig {
    normalizeStringifiedJsonFields(config);
    promoteAgentMcpJsonToGlobal(config);
    migratePlaywrightPresetToBundled(config);
    const preserveFreshOnboardingTheme =
        config.themeOnboardingCompleted === false && !config.themeSelectionExplicit;
    const normalized = omitNativeConfig(normalizeDeveloperSettings(
        normalizeThemeConfigRecord(config as unknown as Record<string, unknown>) as unknown as AppConfig,
    ));
    if (preserveFreshOnboardingTheme) {
        normalized.themeId = FIRST_RUN_THEME_ID;
        normalized.themeOnboardingCompleted = false;
    }
    return normalized;
}

/**
 * Remove config left behind by retired providers (TokenDance, OpenCode Go),
 * including the stored API key. Writes under the config lock and
 * only when something is actually removed, so a clean config is never
 * rewritten.
 */
export async function purgeRetiredProviderConfig(): Promise<void> {
    if (isBrowserDevMode()) return;
    await withConfigLock(async () => {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const configPath = await join(dir, CONFIG_FILE);
        const latest = await safeLoadJson<Partial<AppConfig>>(configPath, isValidAppConfig);
        if (!latest) return;
        const record = latest as unknown as Record<string, unknown>;
        if (!purgeRetiredProviders(record)) return;
        await safeWriteJson(configPath, record);
    });
}

// Inspect project history only while the installation is unclassified. Once
// seeded, an explicit pending/completed flag survives later project creation.
async function readStartupOnboardingState(config: Partial<AppConfig> | null) {
    const raw = config as Record<string, unknown> | null;
    if (typeof config?.themeOnboardingCompleted === 'boolean' || hasExistingUserConfig(raw)) {
        return resolveLoadedThemeOnboardingState(raw);
    }
    const existingProjects = await loadProjects().catch(() => []);
    const userHistoryProjects = existingProjects.filter(
        (project) => !isSystemPresetProject(project) && !isDefaultAssistantWorkspacePath(project.path),
    );
    return resolveLoadedThemeOnboardingState(raw, userHistoryProjects.length);
}

export async function ensureManagedCodexProviderDevGateDefault(): Promise<void> {
    if (isBrowserDevMode()) {
        let latest: Partial<AppConfig> = {};
        try {
            const stored = localStorage.getItem('agenteam:config');
            latest = stored ? JSON.parse(stored) as Partial<AppConfig> : {};
        } catch {
            latest = {};
        }
        if (Object.prototype.hasOwnProperty.call(latest, 'managedCodexProviderDevGate')) {
            return;
        }
        const normalized = normalizeThemeConfigRecord(latest);
        localStorage.setItem('agenteam:config', JSON.stringify({
            ...normalized,
            managedCodexProviderDevGate: true,
        }));
        return;
    }

    await withConfigLock(async () => {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const configPath = await join(dir, CONFIG_FILE);
        const rawLatest = await safeLoadJson<Partial<AppConfig>>(configPath, isValidAppConfig);
        const latest = rawLatest ?? {};
        const hasGate = Object.prototype.hasOwnProperty.call(latest, 'managedCodexProviderDevGate');
        const needsSeed = latest.themeOnboardingCompleted === undefined
            && (await readStartupOnboardingState(latest)).isFreshInstall;
        if (hasGate && !needsSeed) return;
        const normalized = normalizeThemeConfigRecord(latest);
        await safeWriteJson(configPath, {
            ...normalized,
            ...(needsSeed ? {
                themeId: FIRST_RUN_THEME_ID,
                appearanceMode: FIRST_RUN_APPEARANCE_MODE,
                themeSelectionExplicit: false,
                themeOnboardingCompleted: false,
            } : {}),
            managedCodexProviderDevGate: latest.managedCodexProviderDevGate ?? true,
        });
    });
}

// ============= Load / Save =============

export async function loadAppConfig(): Promise<AppConfig> {
    const dynamicDefault: AppConfig = {
        ...DEFAULT_CONFIG,
        showDevTools: isDebugMode(),
    };

    if (isBrowserDevMode()) {
        console.log('[configService] Browser mode: loading from localStorage');
        const loaded = mockLoadConfig();
        if (Object.keys(loaded).length > 0) {
            migrateUiLanguageField(loaded);
            migrateModelCatalogRefreshField(loaded);
            migrateUiFontSizeField(loaded);
        }
        const migrated = normalizeThemeConfigRecord(
            loaded as unknown as Record<string, unknown>,
        ) as unknown as AppConfig;
        return normalizeLoadedConfig({ ...dynamicDefault, ...migrated });
    }

    try {
        await ensureConfigDir();
        const dir = await getConfigDir();
        const configPath = await join(dir, CONFIG_FILE);

        const loaded = await safeLoadJson<AppConfig>(configPath, isValidAppConfig);
        if (loaded) {
            const onboardingState = await readStartupOnboardingState(loaded);
            migrateUiLanguageField(loaded);
            migrateModelCatalogRefreshField(loaded);
            migrateUiFontSizeField(loaded);
            // Run the cronNotifications migration BEFORE the dynamicDefault
            // merge — once the default supplies `osNotifications: true`, the
            // legacy field is masked and we can no longer distinguish "user
            // had cron on" from "user had cron off".
            const migrated = migrateOsNotificationsField(
                normalizeThemeConfigRecord(
                    loaded as unknown as Record<string, unknown>,
                ) as unknown as AppConfig,
            );
            if (onboardingState.isFreshInstall && !migrated.themeSelectionExplicit) {
                migrated.themeId = onboardingState.defaultThemeId;
                if (loaded.themeOnboardingCompleted === undefined || !('appearanceMode' in loaded)) {
                    migrated.appearanceMode = onboardingState.defaultAppearanceMode;
                }
            }
            migrated.themeOnboardingCompleted = onboardingState.themeOnboardingCompleted;
            // Heal agent config load-boundary drift before any consumer sees it:
            // - issue #301: `providerEnvJson`/`mcpServersJson` persisted as raw
            //   objects instead of stringified JSON;
            // - issue #398: selected custom MCP definitions stranded only in
            //   `agents[].mcpServersJson`, missing from global `mcpServers`.
            // Done before the dynamicDefault merge (agents live in `loaded`).
            //
            // Deliberately IN-MEMORY ONLY — we do NOT persist here. A
            // fire-and-forget `saveAppConfig` from `loadAppConfig` races with
            // `atomicModifyConfig` (which calls `loadAppConfig` while holding
            // `withConfigLock`): the queued save would land after the modifier's
            // write and clobber it. The disk heals opportunistically on the next
            // real config write (its `before` snapshot is taken post-normalize),
            // and the independent Rust reader normalizes the same way at boot.
            normalizeStringifiedJsonFields(migrated);
            promoteAgentMcpJsonToGlobal(migrated);
            migratePlaywrightPresetToBundled(migrated);
            const merged = normalizeDeveloperSettings({ ...dynamicDefault, ...migrated });
            return omitNativeConfig(migrateImBotConfig(merged));
        }
        const freshState = await readStartupOnboardingState(null);
        const normalizedFresh = normalizeLoadedConfig(dynamicDefault);
        return {
            ...normalizedFresh,
            themeId: freshState.defaultThemeId,
            appearanceMode: freshState.defaultAppearanceMode,
            themeSelectionExplicit: false,
            themeOnboardingCompleted: freshState.themeOnboardingCompleted,
        };
    } catch (error) {
        console.error('[configService] Failed to load app config:', error);
        return normalizeLoadedConfig(dynamicDefault);
    }
}

export async function saveAppConfig(config: AppConfig): Promise<void> {
    if (isBrowserDevMode()) {
        normalizeStringifiedJsonFields(config);
        mockSaveConfig(config);
        return;
    }

    return withConfigLock(async () => {
        try {
            await _writeAppConfigLocked(config);
        } catch (error) {
            console.error('[configService] Failed to save app config:', error);
            throw error;
        }
    });
}

export { CONFIG_CHANGED_EVENT, notifyConfigChanged, type ConfigChangeNotification } from './configEvents';
import { notifyConfigChanged, type ConfigChangeNotification } from './configEvents';

/**
 * Atomically read-modify-write the app config.
 *
 * On a real write (modifier produced a diff), normally fires
 * CONFIG_CHANGED_EVENT so ConfigProvider re-syncs its React state and effects
 * keyed on config fields (e.g. Chat's MCP push) re-run with the new values.
 * Composite multi-file transactions pass `notification: 'deferred'` and
 * publish once after every disk half reaches its final state. Idempotent writes
 * (before === after) do NOT fire the event — keeps the refresh cost
 * proportional to actual change.
 */
export async function atomicModifyConfig(
    modifier: (config: AppConfig) => AppConfig | Promise<AppConfig>,
    options: { notification: ConfigChangeNotification } = { notification: 'immediate' },
): Promise<AppConfig> {
    if (isBrowserDevMode()) {
        const latest = await loadAppConfig();
        const before = JSON.stringify(latest);
        const modified = await modifier(latest);
        normalizeStringifiedJsonFields(modified);
        mockSaveConfig(modified);
        if (JSON.stringify(modified) !== before && options.notification === 'immediate') {
            notifyConfigChanged('atomicModifyConfig');
        }
        return modified;
    }
    const result = await withConfigLock(async () => {
        const latest = await loadAppConfig();
        const before = JSON.stringify(latest);
        const modified = await modifier(latest);
        normalizeStringifiedJsonFields(modified);
        if (JSON.stringify(modified) === before) {
            return { config: modified, changed: false };
        }
        await _writeAppConfigLocked(modified);
        return { config: modified, changed: true };
    });
    if (result.changed && options.notification === 'immediate') {
        notifyConfigChanged('atomicModifyConfig');
    }
    return result.config;
}

/**
 * Internal: write config to disk without acquiring withConfigLock.
 * MUST only be called from within a withConfigLock block.
 */
async function _writeAppConfigLocked(config: AppConfig): Promise<void> {
    const normalized = normalizeLoadedConfig(config);
    if (isBrowserDevMode()) {
        mockSaveConfig(normalized);
        return;
    }
    await ensureConfigDir();
    const dir = await getConfigDir();
    const configPath = await join(dir, CONFIG_FILE);
    const latest = await safeLoadJson<AppConfig>(configPath, isValidAppConfig);
    const current = latest as (AppConfig & Record<string, unknown>) | null;
    const next: AppConfig & Record<string, unknown> = { ...normalized };
    for (const key of NATIVE_CONFIG_KEYS) {
        if (current && Object.hasOwn(current, key)) next[key] = current[key];
    }
    await safeWriteJson(configPath, next);
}

// ============= Available Providers Cache =============

// ============= Bundled Workspace =============

let _bundledWorkspaceChecked = false;

export async function ensureBundledWorkspace(): Promise<boolean> {
    if (_bundledWorkspaceChecked) return false;
    _bundledWorkspaceChecked = true;

    if (isBrowserDevMode()) return false;

    try {
        // Lazy import to break circular dep (addProject is in projectService)
        const { addProject, applyProjectPatch, loadProjects, patchProject, saveProjects } = await import('./projectService');

        const { invoke } = await import('@tauri-apps/api/core');
        const result = await invoke<{ path: string; is_new: boolean }>('cmd_initialize_bundled_workspace');
        const found = await withProjectsLock(async () => {
            const projects = await loadProjects();
            const index = projects.findIndex(p => workspacePathsEqual(p.path, result.path));
            if (index < 0) return false;

            const project = projects[index];
            const metadataPatch = getSystemPresetProjectMetadataPatch(project, DEFAULT_SYSTEM_PRESET_WORKSPACE_ID);
            if (Object.keys(metadataPatch).length > 0) {
                projects[index] = applyProjectPatch(project, metadataPatch);
                try {
                    await saveProjects(projects);
                } catch (e) {
                    if (isLockBusyError(e)) throw e;
                    console.warn('[configService] Failed to repair bundled workspace metadata:', e);
                }
            }
            return true;
        });
        if (found) return result.is_new;

        const project = await addProject(result.path);
        // Name the first-launch project in the UI language in effect right now
        // (displayName is stored, so it is not re-translated later).
        try {
            const config = await loadAppConfig();
            const systemLocale = typeof navigator === 'undefined'
                ? undefined
                : navigator.languages?.[0] ?? navigator.language;
            const locale = resolveEffectiveLocale(config.uiLanguage, systemLocale);
            const metadataPatch = getSystemPresetProjectMetadataPatch(project, DEFAULT_SYSTEM_PRESET_WORKSPACE_ID, locale);
            await patchProject(project.id, metadataPatch);
        } catch (e) {
            if (isLockBusyError(e)) throw e;
            console.warn('[configService] Failed to set bundled workspace icon:', e);
        }

        if (result.is_new && !project.hidden) {
            await withConfigLock(async () => {
                const config = await loadAppConfig();
                if (!config.defaultWorkspacePath) {
                    await _writeAppConfigLocked({ ...config, defaultWorkspacePath: result.path });
                }
            });
            console.log('[configService] Bundled workspace initialized:', result.path);
            return result.is_new;
        }

        console.log(result.is_new
            ? '[configService] Bundled workspace initialized without default selection:'
            : '[configService] Bundled workspace recovered into projects:', result.path);
        return true;
    } catch (err) {
        if (isLockBusyError(err)) {
            _bundledWorkspaceChecked = false;
            throw err;
        }
        console.warn('[configService] ensureBundledWorkspace failed:', err);
        return false;
    }
}

// ============= Self-Awareness Workspace (Bug Report) =============

const SELF_AWARENESS_PROJECT_NAME = 'AgenTeam 诊断';
/** Name the diagnostics workspace was registered under before the rebrand. */
const LEGACY_SELF_AWARENESS_PROJECT_NAME = 'MyAgents 诊断';

/**
 * Ensure ~/.agenteam is registered as an internal project. Called on-demand when user triggers bug report.
 *
 * Accepts ConfigProvider's wrapped actions (addProject/patchProject) so that both disk AND React state
 * are updated. Calling projectService directly would only write to disk, leaving ConfigProvider stale.
 */
export async function ensureSelfAwarenessWorkspace(
    projects: Project[],
    addProject: (path: string) => Promise<Project>,
    patchProject: (id: string, updates: Partial<Omit<Project, 'id'>>) => Promise<void>,
): Promise<Project | null> {
    if (isBrowserDevMode()) return null;
    try {
        const dir = await getConfigDir();
        let project = projects.find(p => workspacePathsEqual(p.path, dir));
        if (!project) {
            project = await addProject(dir);
        }
        // Also renames the workspace registered under the upstream product name.
        if (project && (!project.internal || project.name === LEGACY_SELF_AWARENESS_PROJECT_NAME)) {
            await patchProject(project.id, { internal: true, name: SELF_AWARENESS_PROJECT_NAME });
            // patchProject updates both disk and React state; use the patched fields locally
            project = { ...project, internal: true, name: SELF_AWARENESS_PROJECT_NAME };
        }
        return project ?? null;
    } catch (err) {
        console.warn('[configService] ensureSelfAwarenessWorkspace failed:', err);
        return null;
    }
}
