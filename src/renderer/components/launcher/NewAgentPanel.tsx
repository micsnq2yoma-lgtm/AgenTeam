/**
 * NewAgentPanel — the single "New Team" surface (list → detail in one dialog).
 *
 * Step 1 offers "New blank team" plus built-in "AgenTeam Templates" (Project
 * Execution Team & Advisory Team). Legacy "My templates / Add template" UI is
 * removed while keeping `templateService.ts` and backend commands intact for
 * backward compatibility.
 *
 * Step 2 for an AgenTeam template renders `TemplateConfigView` to configure
 * team name, optional linked working directory, per-member model / reasoning /
 * permission / IDENTITY.md, IM bot binding (defaulting to the team lead), and
 * collapsible workflow prompts before one-click creation.
 */

import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { basename, dirname, join } from '@tauri-apps/api/path';
import { getAgenteamDataDir } from '@/utils/appDataDir';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { exists } from '@tauri-apps/plugin-fs';

import type { SessionMetadata } from '@/api/sessionClient';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  FileCheckIcon,
  FolderIcon,
  LoaderIcon,
  PlusIcon,
} from '@/components/icons';
import { track } from '@/analytics';
import { resolveInitialHelperModel } from '@/components/HelperModelPicker';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import PathInputDialog from '@/components/PathInputDialog';
import { useToast } from '@/components/Toast';
import { Popover } from '@/components/ui/Popover';
import type { Project } from '@/config/types';

// Lazy-load WorkspaceConfigPanel so mounting GlobalSidebar / NewAgentPanel does not
// eagerly pull heavy editor dependencies (e.g. monaco-editor) into the shell chunk or jsdom tests.
const LazyWorkspaceConfigPanel = lazy(() => import('@/components/WorkspaceConfigPanel'));
import { isProviderAvailable } from '@/config/configService';
import { DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID, PRESET_TEMPLATES } from '@/config/types';
import { ProjectAlreadyExistsError, ProjectDisplayNameConflictError } from '@/config/services/projectService';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import {
  findProjectWithDuplicateDisplayName,
  suggestUniqueProjectDisplayName,
} from '../../../shared/projectDisplayName';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { clampEffortForProviderModel } from '@/utils/reasoningEffortClamp';
import { CC_MODELS } from '../../../shared/types/runtime';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useConfig } from '@/hooks/useConfig';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  filterVisibleProvidersForModelMenu,
} from '@/utils/antigravityCatalog';
import { isBrowserDevMode, pickFolderForDialog } from '@/utils/browserMock';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { openExternal } from '@/utils/openExternal';
import { shortenPathForDisplay } from '@/utils/pathDetection';
import {
  BUILTIN_TEAM_TEMPLATES,
  createDraftMembersFromTemplate,
  createExtraDraftMember,
  DEFAULT_TEMPLATE_DOMAIN_MODE,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type BuiltinTeamTemplate,
  type DefaultModelSelection,
} from '@/features/team-templates/builtinTemplates';
import {
  collectBindableImBots,
  provisionTeamFromTemplate,
  removePreparedTeamFolder,
} from '@/features/team-templates/templateProvisioner';
import TemplateConfigView, {
  type TemplateAntigravityCatalog,
  type TemplateConfigDraft,
  type TemplateExternalCliCatalog,
} from '@/features/team-templates/TemplateConfigView';
import { TemplatePixelScene } from '@/features/team-templates/TemplatePixelScene';
import WorkspaceIcon from './WorkspaceIcon';
import WorkspaceIconGrid, { WORKSPACE_ICON_GRID_PANEL_CLASS } from './WorkspaceIconGrid';
import {
  classifyFolderConflict,
  deriveWorkspaceFolderName,
  detectProjectInstructionFile,
  displaySeparator,
  PROJECT_INSTRUCTION_FILES,
  splitPathForDisplay,
  type CheckedPaths,
} from './newAgentPanelModel';

// Above the sidebar flyout (z-240/245) and below Popover (260) / ConfirmDialog (300).
const PANEL_Z = 250;

type TeamLocation = 'default' | 'new' | 'existing';

interface TeamDraft {
  kind: 'team';
  location: TeamLocation;
  /** Chosen folder when `location === 'existing'`; the folder to create when `location === 'new'`. */
  folderPath: string;
  /** Parent of the folder to create when `location === 'new'`. */
  parentDir: string;
  defaultParentDir: string;
  name: string;
  icon: string;
}

type Page =
  | { view: 'list' }
  | { view: 'team'; draft: TeamDraft }
  | { view: 'template'; draft: TemplateConfigDraft; parentDir: string };

type Busy = 'picking' | 'creating' | null;

export interface NewAgentCreatedMeta {
  /** Persisted lead employee session created during template provisioning. */
  leadSession?: SessionMetadata | null;
}

interface NewAgentPanelProps {
  onClose: () => void;
  /** Fired after the workspace is registered, right before the panel closes. */
  onCreated: (project: Project, meta?: NewAgentCreatedMeta) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Destination for a new team folder: `<dir>/<name>`, then `<name>-2` … on collision. */
async function findAvailablePath(dir: string, name: string): Promise<string> {
  const first = await join(dir, name);
  if (!(await exists(first))) return first;
  for (let i = 2; i <= 100; i++) {
    const candidate = await join(dir, `${name}-${i}`);
    if (!(await exists(candidate))) return candidate;
  }
  return join(dir, `${name}-${Date.now()}`);
}

async function resolveDefaultParentDir(): Promise<string> {
  try {
    return await join(await getAgenteamDataDir(), 'projects');
  } catch {
    return '';
  }
}

const ASSISTANT_TEMPLATE = PRESET_TEMPLATES.find((tpl) => tpl.id === DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID);

/** Parent directory a new team folder is created under (null when adopting an existing folder). */
function teamParentDir(draft: TeamDraft): string | null {
  if (draft.location === 'existing') return null;
  return draft.location === 'new' ? draft.parentDir : draft.defaultParentDir;
}

async function folderLeaf(path: string): Promise<string> {
  try {
    const name = await basename(path);
    if (name.trim()) return name;
  } catch {
    // fall through to the pure split
  }
  return splitPathForDisplay(path).leaf || path;
}

export default memo(function NewAgentPanel({ onClose, onCreated }: NewAgentPanelProps) {
  const { t, i18n } = useTranslation('launcher');
  const toast = useToast();
  const {
    config,
    projects,
    providers = [],
    apiKeys = {},
    providerVerifyStatus = {},
    addProject,
    removeProject,
    refreshConfig,
  } = useConfig();

  const [page, setPage] = useState<Page>({ view: 'list' });
  const [pageEnter, setPageEnter] = useState<'forward' | 'back' | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [childPopoverOpen, setChildPopoverOpen] = useState(false);
  const [pathDialog, setPathDialog] = useState<{ folderName: string; defaultPath: string } | null>(null);
  const [detection, setDetection] = useState<{ root: string; results: CheckedPaths } | null>(null);
  const [resolvedFolder, setResolvedFolder] = useState<{ parentDir: string; folderName: string; leaf: string } | null>(null);
  const [postCreateImWizardDir, setPostCreateImWizardDir] = useState<string | null>(null);

  const avatarRef = useRef<HTMLButtonElement>(null);
  const pathResolverRef = useRef<((path: string | null) => void) | null>(null);
  const mountedRef = useRef(false);
  /**
   * Synchronous single-flight lock for team creation. `busy` is React state and
   * only disables the button after the next commit, so a rapid second click or
   * an Enter + click in the same tick could otherwise start two provisioning
   * runs (two folders, then a duplicate-name rejection).
   */
  const createInFlightRef = useRef(false);
  const projectsRef = useRef(projects);
  const toastRef = useRef(toast);
  const touchedMemberModelsRef = useRef<Set<string>>(new Set());
  const autoAppliedAntigravityDefaultRef = useRef(false);
  useLayoutEffect(() => {
    projectsRef.current = projects;
    toastRef.current = toast;
  }, [projects, toast]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isTemplatePage = page.view === 'template';
  const visibleProviders = useMemo(
    () => filterVisibleProvidersForModelMenu(providers),
    [providers],
  );
  const hasManagedCodexProvider = useMemo(
    () => visibleProviders.some(
      (provider) => isRuntimeBackedProvider(provider)
        && isProviderAvailable(provider, apiKeys, providerVerifyStatus)
        && provider.models.length > 0,
    ),
    [apiKeys, providerVerifyStatus, visibleProviders],
  );

  const runtimeDetection = useRuntimeDetections(isTemplatePage);
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: isTemplatePage && runtimeDetection.detections.antigravity.installed,
    onRedetect: runtimeDetection.retry,
  });
  const codexCliCatalog = useRuntimeModelCatalog(
    'codex',
    isTemplatePage && runtimeDetection.detections.codex.installed && !hasManagedCodexProvider,
  );

  const antigravityDefaultModel = useMemo(
    () => antigravityCatalog.models.find((m) => m.isCurrent ?? m.isDefault)?.value
      ?? antigravityCatalog.models[0]?.value,
    [antigravityCatalog.models],
  );
  const codexCliDefaultModel = useMemo(
    () => codexCliCatalog.models.find((m) => m.isCurrent ?? m.isDefault)?.value
      ?? codexCliCatalog.models[0]?.value,
    [codexCliCatalog.models],
  );

  const prefersAntigravityDefault =
    config?.defaultModelSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
    || config?.defaultProviderId === ANTIGRAVITY_CLI_PROVIDER_ID
    || (config?.defaultIntegratedRuntime as string | undefined) === 'antigravity';

  const defaultModelSelection = useMemo<DefaultModelSelection>(() => {
    const agyReady = antigravityCatalog.readiness === 'ready' && Boolean(antigravityDefaultModel);
    const configuredSelection = config?.defaultModelSelection;
    const rawConfiguredEffort = configuredSelection?.reasoningEffort?.trim();
    const configuredEffort = rawConfiguredEffort && rawConfiguredEffort !== 'default'
      ? rawConfiguredEffort
      : undefined;
    if (
      configuredSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
      && configuredSelection.model?.trim()
    ) {
      // The Antigravity catalogue is loaded lazily (only once Step 2 opens),
      // so gating this on `readiness === 'ready'` made the *first* open fall
      // through to the previous default. The model id is a config value, not
      // catalogue data — honour it immediately.
      return {
        runtime: 'antigravity',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        model: configuredSelection.model.trim(),
        ...(configuredEffort ? { reasoningEffort: configuredEffort } : {}),
      };
    } else if (configuredSelection?.providerId && configuredSelection.model?.trim()) {
      const configuredProvider = visibleProviders.find(
        (item) =>
          item.id === configuredSelection.providerId
          && isProviderAvailable(item, apiKeys, providerVerifyStatus)
          && item.models.some((m) => m.model === configuredSelection.model),
      );
      if (configuredProvider) {
        const trimmedModel = configuredSelection.model.trim();
        const runtimeBacked = isRuntimeBackedProvider(configuredProvider);
        const modelEntity = configuredProvider.models.find((m) => m.model === trimmedModel);
        const clampedEffort = configuredEffort
          ? clampEffortForProviderModel({
              effort: configuredEffort,
              provider: configuredProvider,
              model: trimmedModel,
              runtime: runtimeBacked ? 'codex' : 'builtin',
              managedProviderRuntimeActive: runtimeBacked && modelEntity?.supportedReasoningEfforts === undefined,
            })
          : undefined;
        return {
          runtime: runtimeBacked ? 'codex' : 'builtin',
          providerId: configuredProvider.id,
          model: trimmedModel,
          ...(clampedEffort && clampedEffort !== 'default' ? { reasoningEffort: clampedEffort } : {}),
        };
      }
    }
    if (prefersAntigravityDefault && agyReady && antigravityDefaultModel) {
      return {
        runtime: 'antigravity',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        model: antigravityDefaultModel,
      };
    }

    const initial = resolveInitialHelperModel(
      visibleProviders,
      apiKeys,
      providerVerifyStatus,
      {
        providerId: config?.defaultProviderId ?? undefined,
        model: undefined,
      },
    );
    if (initial.providerId && initial.model) {
      const provider = visibleProviders.find((item) => item.id === initial.providerId);
      return {
        runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin',
        providerId: initial.providerId,
        model: initial.model,
      };
    }

    if (agyReady && antigravityDefaultModel) {
      return {
        runtime: 'antigravity',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        model: antigravityDefaultModel,
      };
    }

    if (runtimeDetection.detections['claude-code'].installed) {
      const ccModel = CC_MODELS.find((m) => m.value.trim().length > 0)?.value;
      if (ccModel) {
        return {
          runtime: 'claude-code',
          providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
          model: ccModel,
        };
      }
    }

    if (codexCliDefaultModel) {
      return {
        runtime: 'codex',
        providerId: SYSTEM_CODEX_PROVIDER_ID,
        model: codexCliDefaultModel,
      };
    }

    return {};
  }, [
    antigravityCatalog.readiness,
    antigravityDefaultModel,
    apiKeys,
    codexCliDefaultModel,
    config?.defaultModelSelection,
    config?.defaultProviderId,
    prefersAntigravityDefault,
    providerVerifyStatus,
    runtimeDetection.detections,
    visibleProviders,
  ]);

  const templateAntigravityCatalog = useMemo<TemplateAntigravityCatalog>(
    () => ({
      readiness: antigravityCatalog.readiness,
      models: antigravityCatalog.models,
      loading: antigravityCatalog.loading,
      error: antigravityCatalog.error,
      onRetry: antigravityCatalog.refresh,
      onLogin: () => {
        void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
      },
      onUpdate: () => {
        void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
      },
    }),
    [
      antigravityCatalog.error,
      antigravityCatalog.loading,
      antigravityCatalog.models,
      antigravityCatalog.readiness,
      antigravityCatalog.refresh,
    ],
  );

  const templateCodexCliCatalog = useMemo<TemplateExternalCliCatalog>(
    () => ({
      models: codexCliCatalog.models,
      loading: codexCliCatalog.loading,
      error: codexCliCatalog.error,
      onRetry: codexCliCatalog.retry,
    }),
    [codexCliCatalog.error, codexCliCatalog.loading, codexCliCatalog.models, codexCliCatalog.retry],
  );

  // Hydrate template member models when async local CLI catalogs (e.g. Antigravity)
  // finish loading after entering Step 2, without overwriting user selections.
  useEffect(() => {
    if (!isTemplatePage || !defaultModelSelection.model) return;
    const preferAntigravity =
      prefersAntigravityDefault
      && defaultModelSelection.runtime === 'antigravity'
      && !autoAppliedAntigravityDefaultRef.current;

    setPage((current) => {
      if (current.view !== 'template') return current;
      let changed = false;
      const nextMembers = current.draft.members.map((member) => {
        if (touchedMemberModelsRef.current.has(member.localId)) return member;
        const shouldFillEmpty = !member.model;
        const shouldSwitchToPreferredAgy = preferAntigravity && member.runtime !== 'antigravity';
        if (!shouldFillEmpty && !shouldSwitchToPreferredAgy) return member;
        changed = true;
        const nextProviderId = defaultModelSelection.providerId ?? member.providerId;
        const nextModel = defaultModelSelection.model ?? member.model;
        const nextProvider = visibleProviders.find((item) => item.id === nextProviderId);
        const nextRuntimeBacked = nextProvider ? isRuntimeBackedProvider(nextProvider) : false;
        const nextModelEntity = nextProvider?.models.find((m) => m.model === nextModel);
        const rawNextEffort = defaultModelSelection.reasoningEffort ?? member.reasoningEffort;
        const clampedNextEffort = nextProvider && rawNextEffort
          ? clampEffortForProviderModel({
              effort: rawNextEffort,
              provider: nextProvider,
              model: nextModel,
              runtime: nextRuntimeBacked ? 'codex' : 'builtin',
              managedProviderRuntimeActive: nextRuntimeBacked && nextModelEntity?.supportedReasoningEfforts === undefined,
            })
          : rawNextEffort;
        return {
          ...member,
          runtime: defaultModelSelection.runtime ?? member.runtime,
          providerId: nextProviderId,
          model: nextModel,
          reasoningEffort: clampedNextEffort && clampedNextEffort !== 'default' ? clampedNextEffort : '',
        };
      });
      if (preferAntigravity) {
        autoAppliedAntigravityDefaultRef.current = true;
      }
      if (!changed) return current;
      return {
        ...current,
        draft: {
          ...current.draft,
          members: nextMembers,
        },
      };
    });
  }, [defaultModelSelection, isTemplatePage, prefersAntigravityDefault, visibleProviders]);

  const imBotCandidates = useMemo(
    () => collectBindableImBots(config, projects, i18n.language),
    [config, i18n.language, projects],
  );

  const teamDraft = page.view === 'team' ? page.draft : null;
  const templateDraft = page.view === 'template' ? page.draft : null;
  const activeBuiltinTemplate = useMemo(
    () => (templateDraft ? getBuiltinTeamTemplate(templateDraft.templateId) : null),
    [templateDraft],
  );

  // ---------- navigation ----------

  const resetDetailLayers = useCallback(() => {
    setIconPickerOpen(false);
    setChildPopoverOpen(false);
    setError(null);
    setCreateSucceeded(false);
  }, []);

  const goBack = useCallback(() => {
    resetDetailLayers();
    setPageEnter('back');
    setPage({ view: 'list' });
  }, [resetDetailLayers]);

  const updateTeamDraft = useCallback((patch: Partial<TeamDraft>) => {
    setPage((current) => (current.view === 'team'
      ? { view: 'team', draft: { ...current.draft, ...patch } }
      : current));
  }, []);

  const updateTemplateDraft = useCallback((updater: (prev: TemplateConfigDraft) => TemplateConfigDraft) => {
    setError(null);
    setPage((current) => {
      if (current.view !== 'template') return current;
      const nextDraft = updater(current.draft);
      for (const nextMember of nextDraft.members) {
        const prevMember = current.draft.members.find((m) => m.localId === nextMember.localId);
        if (
          prevMember
          && (
            prevMember.model !== nextMember.model
            || prevMember.providerId !== nextMember.providerId
            || prevMember.runtime !== nextMember.runtime
          )
        ) {
          touchedMemberModelsRef.current.add(nextMember.localId);
        }
      }
      return { ...current, draft: nextDraft };
    });
  }, []);

  const requestClose = useCallback(() => {
    if (busy === 'creating') return;
    onClose();
  }, [busy, onClose]);

  useCloseLayer(() => {
    if (postCreateImWizardDir) return false;
    requestClose();
    return true;
  }, PANEL_Z);

  // ---------- folder picking ----------

  const pickFolder = useCallback(async (title: string): Promise<string | null> => {
    if (isBrowserDevMode()) {
      const info = await pickFolderForDialog();
      if (!info) return null;
      return new Promise((resolve) => {
        pathResolverRef.current = resolve;
        setPathDialog(info);
      });
    }
    const selected = await openDialog({ directory: true, multiple: false, title });
    return typeof selected === 'string' ? selected : null;
  }, []);

  const settlePathDialog = useCallback((path: string | null) => {
    setPathDialog(null);
    const resolve = pathResolverRef.current;
    pathResolverRef.current = null;
    resolve?.(path);
  }, []);

  /** Pick a local folder; a registered folder is rejected and the choice is discarded. */
  const pickLocalFolder = useCallback(async (): Promise<string | null> => {
    const path = await pickFolder(t('dialogs.pickProjectFolder'));
    if (!path || !mountedRef.current) return null;
    const conflict = classifyFolderConflict(projectsRef.current, path);
    if (conflict) {
      toastRef.current.error(conflict.kind === 'archived' ? t('newAgentPanel.errors.archived') : t('newAgentPanel.errors.exists'));
      return null;
    }
    return path;
  }, [pickFolder, t]);

  const handleOpenTeam = useCallback(async () => {
    if (busy) return;
    const defaultParentDir = await resolveDefaultParentDir();
    if (!mountedRef.current) return;
    resetDetailLayers();
    setPageEnter('forward');
    setPage({
      view: 'team',
      draft: {
        kind: 'team',
        location: 'default',
        folderPath: '',
        parentDir: defaultParentDir,
        defaultParentDir,
        name: '',
        icon: '',
      },
    });
  }, [busy, resetDetailLayers]);

  const handleOpenBuiltinTemplate = useCallback(async (tpl: BuiltinTeamTemplate) => {
    if (busy) return;
    const parentDir = await resolveDefaultParentDir();
    if (!mountedRef.current) return;
    const locale = resolvePromptLocale(i18n.language);
    const mode = DEFAULT_TEMPLATE_DOMAIN_MODE;
    const modePrompts = getTemplateModePrompts(tpl, mode);
    const suggestedName = suggestUniqueProjectDisplayName(projectsRef.current, t(tpl.defaultTeamNameKey));
    const members = createDraftMembersFromTemplate(tpl, defaultModelSelection, i18n.language, mode).map((member) => {
      const memberProvider = visibleProviders.find((item) => item.id === member.providerId);
      if (!memberProvider || !member.reasoningEffort) return member;
      const runtimeBacked = isRuntimeBackedProvider(memberProvider);
      const modelEntity = memberProvider.models.find((m) => m.model === member.model);
      const clamped = clampEffortForProviderModel({
        effort: member.reasoningEffort,
        provider: memberProvider,
        model: member.model,
        runtime: runtimeBacked ? 'codex' : 'builtin',
        managedProviderRuntimeActive: runtimeBacked && modelEntity?.supportedReasoningEfforts === undefined,
      });
      return {
        ...member,
        reasoningEffort: clamped !== 'default' ? clamped : '',
      };
    });
    touchedMemberModelsRef.current.clear();
    autoAppliedAntigravityDefaultRef.current = false;
    resetDetailLayers();
    setPageEnter('forward');
    setPage({
      view: 'template',
      parentDir,
      draft: {
        templateId: tpl.id,
        domainMode: mode,
        teamName: suggestedName,
        linkedWorkDir: '',
        members,
        imBinding: { kind: 'none' },
        teamMd: modePrompts.teamMd[locale],
        soulMd: modePrompts.soulMd[locale],
        memoryMd: modePrompts.memoryMd[locale],
      },
    });
  }, [busy, defaultModelSelection, i18n.language, resetDetailLayers, t, visibleProviders]);

  const handlePickTemplateWorkDir = useCallback(async () => {
    if (busy || page.view !== 'template') return;
    setBusy('picking');
    try {
      const selected = await pickFolder(t('dialogs.pickProjectFolder'));
      if (selected && mountedRef.current) {
        updateTemplateDraft((prev) => ({ ...prev, linkedWorkDir: selected }));
      }
    } catch (err) {
      toastRef.current.error(t('newAgentPanel.errors.pickFailed', { message: errorMessage(err) }));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [busy, page.view, pickFolder, t, updateTemplateDraft]);

  const handleAddTemplateMember = useCallback(() => {
    if (!activeBuiltinTemplate) return;
    updateTemplateDraft((prev) => ({
      ...prev,
      members: [
        ...prev.members,
        createExtraDraftMember(activeBuiltinTemplate, prev.members, defaultModelSelection, i18n.language, prev.domainMode),
      ],
    }));
  }, [activeBuiltinTemplate, defaultModelSelection, i18n.language, updateTemplateDraft]);

  const handleRemoveTemplateMember = useCallback((localId: string) => {
    updateTemplateDraft((prev) => ({
      ...prev,
      members: prev.members.filter((item) => item.localId !== localId),
    }));
  }, [updateTemplateDraft]);

  /** Switch (or re-pick) the team location; a cancelled picker keeps the previous choice. */
  const handleSelectLocation = useCallback(async (location: TeamLocation) => {
    if (busy || !teamDraft) return;
    if (location === 'default') {
      updateTeamDraft({ location });
      return;
    }
    setBusy('picking');
    try {
      if (location === 'existing') {
        const path = await pickLocalFolder();
        if (!path || !mountedRef.current) return;
        const leaf = await folderLeaf(path);
        setPage((current) => {
          if (current.view !== 'team') return current;
          const name = current.draft.name.trim()
            ? current.draft.name
            : suggestUniqueProjectDisplayName(projectsRef.current, leaf);
          return { view: 'team', draft: { ...current.draft, location, folderPath: path, name } };
        });
      } else if (isBrowserDevMode()) {
        const parent = await pickFolder(t('newAgentPanel.pickParentDirTitle'));
        if (!parent || !mountedRef.current) return;
        updateTeamDraft({ location, parentDir: parent, folderPath: '' });
      } else {
        const baseDir = teamDraft.parentDir || teamDraft.defaultParentDir;
        const suggested = deriveWorkspaceFolderName(teamDraft.name) || t('newAgentPanel.newFolderDefaultName');
        const target = await saveDialog({
          title: t('newAgentPanel.pickNewFolderTitle'),
          defaultPath: baseDir ? await join(baseDir, suggested) : suggested,
        });
        if (!target || !mountedRef.current) return;
        if (await exists(target)) {
          toastRef.current.error(t('newAgentPanel.errors.folderExists'));
          return;
        }
        const conflict = classifyFolderConflict(projectsRef.current, target);
        if (conflict) {
          toastRef.current.error(conflict.kind === 'archived' ? t('newAgentPanel.errors.archived') : t('newAgentPanel.errors.exists'));
          return;
        }
        const parent = await dirname(target);
        const leaf = await folderLeaf(target);
        if (!mountedRef.current) return;
        setPage((current) => {
          if (current.view !== 'team') return current;
          const name = current.draft.name.trim()
            ? current.draft.name
            : suggestUniqueProjectDisplayName(projectsRef.current, leaf);
          return { view: 'team', draft: { ...current.draft, location, parentDir: parent, folderPath: target, name } };
        });
      }
    } catch (err) {
      toastRef.current.error(t('newAgentPanel.errors.pickFailed', { message: errorMessage(err) }));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }, [busy, pickFolder, pickLocalFolder, t, teamDraft, updateTeamDraft]);

  // ---------- detection & path preview (blank team) ----------

  const adoptingFolder = teamDraft !== null && teamDraft.location === 'existing' && !!teamDraft.folderPath;
  const detectionRoot = adoptingFolder && teamDraft ? teamDraft.folderPath : null;
  const fileService = useWorkspaceFileService(detectionRoot);
  const { checkPaths } = fileService;

  useEffect(() => {
    if (!detectionRoot) return;
    let cancelled = false;
    checkPaths({ paths: [...PROJECT_INSTRUCTION_FILES] })
      .then((result) => {
        if (!cancelled) setDetection({ root: detectionRoot, results: result?.results ?? {} });
      })
      .catch(() => {
        if (!cancelled) setDetection({ root: detectionRoot, results: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [checkPaths, detectionRoot]);

  const detected = detection && detection.root === detectionRoot ? detection.results : null;

  const blankTeamParentDir = teamDraft ? teamParentDir(teamDraft) ?? '' : '';
  const blankTeamFolderName = blankTeamParentDir && teamDraft ? deriveWorkspaceFolderName(teamDraft.name) : '';

  useEffect(() => {
    if (!blankTeamParentDir || !blankTeamFolderName) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      findAvailablePath(blankTeamParentDir, blankTeamFolderName)
        .then(async (path) => {
          const leaf = await folderLeaf(path);
          if (!cancelled) setResolvedFolder({ parentDir: blankTeamParentDir, folderName: blankTeamFolderName, leaf });
        })
        .catch(() => {
          // Preview falls back to the derived name; creation re-resolves the path.
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [blankTeamFolderName, blankTeamParentDir]);

  // ---------- create ----------

  const [createSucceeded, setCreateSucceeded] = useState(false);
  const activeName = teamDraft ? teamDraft.name : templateDraft ? templateDraft.teamName : '';
  const suppressDuplicateNameCheck = busy === 'creating' || createSucceeded || Boolean(postCreateImWizardDir);
  const duplicateNameProject = useMemo(
    () => (
      activeName && !suppressDuplicateNameCheck
        ? findProjectWithDuplicateDisplayName(projects, activeName)
        : undefined
    ),
    [activeName, projects, suppressDuplicateNameCheck],
  );

  const canCreateBlankTeam = !!teamDraft
    && teamDraft.name.trim().length > 0
    && !duplicateNameProject
    && (teamDraft.location === 'existing' || (teamDraft.location === 'new' && !!teamDraft.folderPath)
      ? !!teamDraft.folderPath
      : blankTeamFolderName.length > 0 && blankTeamParentDir.length > 0);

  const templateFolderName = templateDraft ? deriveWorkspaceFolderName(templateDraft.teamName) : '';
  const canCreateTemplateTeam = page.view === 'template'
    && !!activeBuiltinTemplate
    && page.draft.teamName.trim().length > 0
    && !duplicateNameProject
    && templateFolderName.length > 0
    && page.parentDir.length > 0
    && page.draft.members.some((m) => m.name.trim().length > 0);

  const handleCreateBlankTeam = useCallback(async () => {
    if (!teamDraft || busy || !canCreateBlankTeam || createInFlightRef.current) return;
    const displayName = teamDraft.name.trim();
    // Re-check against the freshest projects snapshot before touching disk: the
    // render-time `duplicateNameProject` gate can lag a concurrent create.
    if (findProjectWithDuplicateDisplayName(projectsRef.current, displayName)) {
      setError(t('newAgentPanel.errors.duplicateName'));
      return;
    }
    createInFlightRef.current = true;
    setCreateSucceeded(false);
    setBusy('creating');
    setError(null);
    try {
      const adopt = teamDraft.location === 'existing';
      const parentDir = teamParentDir(teamDraft);
      const destPath = adopt || !parentDir || (teamDraft.location === 'new' && teamDraft.folderPath)
        ? teamDraft.folderPath
        : await findAvailablePath(parentDir, deriveWorkspaceFolderName(displayName));
      const assistant = ASSISTANT_TEMPLATE ?? null;
      let project: Project;
      let prepared = false;
      try {
        await invoke('cmd_prepare_team_folder', {
          destPath,
          adoptExisting: adopt,
          assistantTemplateId: assistant?.id ?? null,
        });
        prepared = true;
        project = await addProject(destPath, {
          displayName,
          icon: teamDraft.icon || undefined,
          ...(assistant
            ? { templateId: assistant.id, templateSource: 'builtin' as const }
            : {}),
          // Blank/custom teams create their first Agent with full autonomy
          // (完全自主) instead of inheriting a possibly narrower global default.
          agentDefaults: { ...(assistant?.agentDefaults ?? {}), permissionMode: 'fullAgency' },
          onExisting: 'reject',
        });
      } catch (err) {
        // Never leave a freshly created folder behind when registration is
        // rejected (duplicate name) — a retry would allocate `-2`. If prepare
        // itself failed, or another project won the path race, the folder may
        // belong to someone else and must not be removed.
        if (!adopt && prepared && !(err instanceof ProjectAlreadyExistsError)) {
          await removePreparedTeamFolder(destPath);
        }
        throw err;
      }
      track('workspace_create', { source: 'team', location: teamDraft.location, assistant: true });
      if (adopt && isBrowserDevMode()) {
        const { parent } = splitPathForDisplay(teamDraft.folderPath.replace(/\\/g, '/'));
        if (parent) window.localStorage.setItem('agenteam:lastProjectDir', parent.replace(/\/$/, ''));
      }
      if (!mountedRef.current) return;
      setCreateSucceeded(true);
      onCreated(project);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      setBusy(null);
      if (err instanceof ProjectAlreadyExistsError) {
        toastRef.current.error(err.archived ? t('newAgentPanel.errors.archived') : t('newAgentPanel.errors.exists'));
      } else if (err instanceof ProjectDisplayNameConflictError) {
        setError(t('newAgentPanel.errors.duplicateName'));
      } else {
        setError(t('newAgentPanel.errors.createFailed', { message: errorMessage(err) }));
      }
    } finally {
      createInFlightRef.current = false;
    }
  }, [addProject, busy, canCreateBlankTeam, onClose, onCreated, t, teamDraft]);

  const handleCreateTemplateTeam = useCallback(async () => {
    if (page.view !== 'template' || !activeBuiltinTemplate || busy || createInFlightRef.current || !canCreateTemplateTeam) return;
    const displayName = page.draft.teamName.trim();
    // Authoritative pre-check before any folder is created: a name that collides
    // with a visible (or archived) team must be blocked with zero side effects.
    if (findProjectWithDuplicateDisplayName(projectsRef.current, displayName)) {
      setError(t('newAgentPanel.errors.duplicateName'));
      return;
    }
    createInFlightRef.current = true;
    setCreateSucceeded(false);
    setBusy('creating');
    setError(null);
    try {
      const destPath = await findAvailablePath(page.parentDir, deriveWorkspaceFolderName(displayName));
      const result = await provisionTeamFromTemplate({
        template: activeBuiltinTemplate,
        destPath,
        displayName,
        icon: activeBuiltinTemplate.icon,
        linkedWorkDir: page.draft.linkedWorkDir || undefined,
        teamMd: page.draft.teamMd,
        soulMd: page.draft.soulMd,
        memoryMd: page.draft.memoryMd,
        members: page.draft.members,
        selectedImBot: page.draft.imBinding.kind === 'existing' ? page.draft.imBinding.candidate : null,
        language: i18n.language,
        addProject,
        removeProject,
        refreshConfig,
      });
      track('workspace_create', {
        source: 'template',
        templateSource: 'builtin',
        templateId: activeBuiltinTemplate.id,
        memberCount: result.employees.length,
        imBound: Boolean(result.boundChannel),
      });
      if (!mountedRef.current) return;
      setCreateSucceeded(true);
      onCreated(result.project, { leadSession: result.leadSession });
      if (page.draft.imBinding.kind === 'wizard') {
        setBusy(null);
        setPostCreateImWizardDir(result.project.path);
      } else {
        onClose();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setBusy(null);
      if (err instanceof ProjectAlreadyExistsError) {
        toastRef.current.error(err.archived ? t('newAgentPanel.errors.archived') : t('newAgentPanel.errors.exists'));
      } else if (err instanceof ProjectDisplayNameConflictError) {
        setError(t('newAgentPanel.errors.duplicateName'));
      } else {
        setError(t('newAgentPanel.errors.createFailed', { message: errorMessage(err) }));
      }
    } finally {
      createInFlightRef.current = false;
    }
  }, [activeBuiltinTemplate, addProject, busy, canCreateTemplateTeam, i18n.language, onClose, onCreated, page, refreshConfig, removeProject, t]);

  // ---------- keyboard ----------

  const handleEscapeKey = useCallback((event: KeyboardEvent) => {
    if (isImeComposingEvent(event) || event.key !== 'Escape') return;
    if (postCreateImWizardDir || pathDialog || iconPickerOpen || childPopoverOpen) return;
    event.preventDefault();
    if (busy === 'creating') return;
    if (page.view !== 'list') goBack();
    else onClose();
  }, [busy, childPopoverOpen, goBack, iconPickerOpen, onClose, page.view, pathDialog, postCreateImWizardDir]);

  const escapeHandlerRef = useRef(handleEscapeKey);
  useLayoutEffect(() => {
    escapeHandlerRef.current = handleEscapeKey;
  }, [handleEscapeKey]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => escapeHandlerRef.current(event);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  // ---------- render ----------

  if (postCreateImWizardDir) {
    return (
      <Suspense fallback={null}>
        <LazyWorkspaceConfigPanel
          agentDir={postCreateImWizardDir}
          initialTab="agent"
          onClose={onClose}
        />
      </Suspense>
    );
  }

  const creating = busy === 'creating';
  const pageKey = page.view === 'list'
    ? 'list'
    : page.view === 'team'
      ? 'detail:team'
      : `detail:template:${page.draft.templateId}`;
  const dialogWidthClass = page.view === 'template'
    ? 'w-[680px]'
    : page.view === 'list'
      ? 'w-[560px]'
      : 'w-[540px]';

  return (
    <OverlayBackdrop onClose={creating ? undefined : onClose} className="z-[250] px-4" portal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('newAgentPanel.team.panelTitle')}
        data-new-agent-panel
        className={`flex max-h-[calc(100vh-48px)] ${dialogWidthClass} max-w-full flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl`}
      >
        <div key={pageKey} className="new-agent-panel-page flex min-h-0 flex-1 flex-col" data-enter={pageEnter ?? undefined}>
          {page.view === 'list' ? (
            <ListPage
              busy={busy}
              onClose={onClose}
              onOpenTeam={() => void handleOpenTeam()}
              onOpenBuiltinTemplate={(tpl) => void handleOpenBuiltinTemplate(tpl)}
            />
          ) : page.view === 'template' && activeBuiltinTemplate ? (
            <TemplateConfigView
              template={activeBuiltinTemplate}
              draft={page.draft}
              duplicateName={Boolean(duplicateNameProject)}
              canCreate={canCreateTemplateTeam}
              creating={creating}
              error={error}
              providers={providers}
              apiKeys={apiKeys}
              verifyStatus={providerVerifyStatus}
              runtimeDetections={runtimeDetection.detections}
              antigravityCatalog={templateAntigravityCatalog}
              codexCliCatalog={templateCodexCliCatalog}
              imBotCandidates={imBotCandidates}
              onChangeDraft={updateTemplateDraft}
              onAddMember={handleAddTemplateMember}
              onRemoveMember={handleRemoveTemplateMember}
              onPickWorkDir={() => void handlePickTemplateWorkDir()}
              onBack={goBack}
              onClose={onClose}
              onCreate={() => void handleCreateTemplateTeam()}
              onChildPopoverOpenChange={setChildPopoverOpen}
            />
          ) : teamDraft ? (
            <>
              {/* Header */}
              <div className="flex shrink-0 items-center gap-1 py-3 pl-3 pr-3">
                <button
                  type="button"
                  onClick={goBack}
                  disabled={creating}
                  aria-label={t('newAgentPanel.back')}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
                >
                  <ChevronLeftIcon className="h-4 w-4" />
                </button>
                <h2 className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--ink-muted)]">
                  {t('newAgentPanel.team.blankTeamTitle')}
                </h2>
                <button
                  type="button"
                  onClick={onClose}
                  disabled={creating}
                  aria-label={t('newAgentPanel.close')}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
                >
                  <CloseIcon className="h-4 w-4" />
                </button>
              </div>

              {/* Body */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-5 pt-1">
                <div className="flex items-center gap-4">
                  <button
                    ref={avatarRef}
                    type="button"
                    onClick={() => setIconPickerOpen((open) => !open)}
                    disabled={creating}
                    aria-label={t('newAgentPanel.changeIcon')}
                    title={t('newAgentPanel.changeIcon')}
                    className="relative flex h-[76px] w-[76px] shrink-0 items-center justify-center rounded-2xl border border-[var(--line)] bg-[var(--paper)] transition-colors hover:border-[var(--line-strong)]"
                  >
                    <WorkspaceIcon icon={teamDraft.icon || undefined} size={44} />
                    <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full border border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink-muted)] shadow-sm">
                      <EditIcon className="h-3 w-3" />
                    </span>
                  </button>
                  <Popover
                    open={iconPickerOpen}
                    onClose={() => setIconPickerOpen(false)}
                    anchorRef={avatarRef}
                    placement="bottom-start"
                    offset={6}
                    unstyled
                    className={`rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-lg ${WORKSPACE_ICON_GRID_PANEL_CLASS}`}
                  >
                    <WorkspaceIconGrid
                      value={teamDraft.icon || undefined}
                      onSelect={(icon) => updateTeamDraft({ icon })}
                    />
                  </Popover>

                  <div className="min-w-0 flex-1">
                    <label
                      className={`group/name relative flex h-[42px] cursor-text items-center rounded-[10px] border bg-[var(--paper)] transition-colors focus-within:bg-[var(--paper-elevated)] focus-within:ring-[3px] ${
                        duplicateNameProject
                          ? 'border-[var(--error)] focus-within:border-[var(--error)] focus-within:ring-[var(--error-bg)]'
                          : 'border-[var(--line-strong)] hover:border-[var(--ink-subtle)] focus-within:border-[var(--accent)] focus-within:ring-[var(--accent-warm-subtle)]'
                      }`}
                    >
                      <input
                        type="text"
                        autoFocus
                        value={teamDraft.name}
                        disabled={creating}
                        aria-invalid={duplicateNameProject ? true : undefined}
                        onChange={(event) => {
                          setError(null);
                          updateTeamDraft({ name: event.target.value });
                        }}
                        onKeyDown={(event) => {
                          if (isImeComposingEvent(event)) return;
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            void handleCreateBlankTeam();
                          }
                        }}
                        placeholder={t('newAgentPanel.team.namePlaceholder')}
                        aria-label={t('newAgentPanel.team.nameLabel')}
                        spellCheck={false}
                        className="h-full w-full min-w-0 bg-transparent pl-3 pr-9 text-lg font-semibold text-[var(--ink)] outline-none placeholder:font-normal placeholder:text-[var(--ink-subtle)]"
                      />
                      <EditIcon className="pointer-events-none absolute right-3 h-3.5 w-3.5 text-[var(--ink-subtle)] transition-opacity group-focus-within/name:opacity-0" />
                    </label>
                    {duplicateNameProject && (
                      <p className="mt-1 text-xs text-[var(--error)]" role="alert">
                        {t('newAgentPanel.errors.duplicateName')}
                      </p>
                    )}
                    <PathLine
                      draft={teamDraft}
                      previewLeaf={resolvedFolder
                        && resolvedFolder.parentDir === blankTeamParentDir
                        && resolvedFolder.folderName === blankTeamFolderName
                        ? resolvedFolder.leaf
                        : blankTeamFolderName}
                      disabled={!!busy}
                      onChange={teamDraft.location === 'default'
                        ? undefined
                        : () => void handleSelectLocation(teamDraft.location)}
                    />
                  </div>
                </div>

                <TeamOptions
                  draft={teamDraft}
                  disabled={!!busy}
                  onSelectLocation={(location) => void handleSelectLocation(location)}
                />

                <BlankTeamInstructionNotice draft={teamDraft} detected={detected} />
              </div>

              {/* Footer */}
              {error && (
                <p className="shrink-0 break-words px-6 pb-2 text-xs text-[var(--error)]" role="alert">{error}</p>
              )}
              <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[var(--line)] px-6 py-4">
                <button
                  type="button"
                  onClick={() => void handleCreateBlankTeam()}
                  disabled={!canCreateBlankTeam || !!busy}
                  className="flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--button-primary-bg)] px-5 py-2.5 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
                >
                  {creating ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <PlusIcon className="h-3.5 w-3.5" />}
                  {t('newAgentPanel.team.createButton')}
                </button>
              </div>
            </>
          ) : null}
        </div>

        {/* Browser dev mode has no native picker; reuse the shared path input. */}
        <PathInputDialog
          isOpen={pathDialog !== null}
          folderName={pathDialog?.folderName ?? ''}
          defaultPath={pathDialog?.defaultPath ?? ''}
          onConfirm={(path) => settlePathDialog(path)}
          onCancel={() => settlePathDialog(null)}
        />
      </div>
    </OverlayBackdrop>
  );
});

// ---------- Step 1 list page ----------

type ListSelection = 'blank' | BuiltinTeamTemplate['id'];

function ListPage({
  busy,
  onClose,
  onOpenTeam,
  onOpenBuiltinTemplate,
}: {
  busy: Busy;
  onClose: () => void;
  onOpenTeam: () => void;
  onOpenBuiltinTemplate: (tpl: BuiltinTeamTemplate) => void;
}) {
  const { t } = useTranslation('launcher');
  const disabled = busy !== null;
  const defaultTemplateId: BuiltinTeamTemplate['id'] = BUILTIN_TEAM_TEMPLATES[0]?.id ?? 'project-execution';
  const [selectedOption, setSelectedOption] = useState<ListSelection>(defaultTemplateId);
  const [hoveredId, setHoveredId] = useState<BuiltinTeamTemplate['id'] | null>(null);

  const selectionOrder = useMemo<ListSelection[]>(
    () => ['blank', ...BUILTIN_TEAM_TEMPLATES.map((tpl) => tpl.id)],
    [],
  );

  const selectedTemplate = useMemo(
    () => BUILTIN_TEAM_TEMPLATES.find((tpl) => tpl.id === selectedOption) ?? null,
    [selectedOption],
  );

  const selectedLabel = selectedOption === 'blank'
    ? t('newAgentPanel.team.blankTeamTitle')
    : selectedTemplate
      ? t(selectedTemplate.nameKey)
      : '';

  const handleNext = useCallback(() => {
    if (disabled) return;
    if (selectedOption === 'blank') {
      onOpenTeam();
      return;
    }
    if (selectedTemplate) {
      onOpenBuiltinTemplate(selectedTemplate);
    }
  }, [disabled, onOpenBuiltinTemplate, onOpenTeam, selectedOption, selectedTemplate]);

  const handleRadioKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (isImeComposingEvent(event) || disabled) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      handleNext();
      return;
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      const idx = selectionOrder.indexOf(selectedOption);
      const next = selectionOrder[(idx + 1) % selectionOrder.length];
      if (next) setSelectedOption(next);
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      const idx = selectionOrder.indexOf(selectedOption);
      const prev = selectionOrder[(idx - 1 + selectionOrder.length) % selectionOrder.length];
      if (prev) setSelectedOption(prev);
    }
  }, [disabled, handleNext, selectedOption, selectionOrder]);

  const blankSelected = selectedOption === 'blank';

  return (
    <>
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--line)] py-4 pl-6 pr-4">
        <h2 className="text-lg font-semibold text-[var(--ink)]">{t('newAgentPanel.team.panelTitle')}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('newAgentPanel.close')}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>

      <div
        role="radiogroup"
        aria-label={t('newAgentPanel.team.panelTitle')}
        onKeyDown={handleRadioKeyDown}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5"
        data-new-agent-panel-list
      >
        {/* Blank Team Radio Row */}
        <button
          type="button"
          role="radio"
          aria-checked={blankSelected}
          disabled={disabled}
          onClick={() => setSelectedOption('blank')}
          onDoubleClick={onOpenTeam}
          data-new-agent-blank-team
          className={`flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-default disabled:opacity-60 ${
            blankSelected
              ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] ring-2 ring-[var(--accent-warm-subtle)]'
              : 'border-[var(--line)] bg-[var(--paper)] hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)]'
          }`}
        >
          <span
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
              blankSelected
                ? 'bg-[var(--accent)] text-[var(--on-accent)]'
                : 'bg-[var(--paper-inset)] text-[var(--ink-muted)]'
            }`}
          >
            <PlusIcon className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--ink)]">
            {t('newAgentPanel.team.blankTeamTitle')}
          </span>
          <span
            aria-hidden="true"
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors ${
              blankSelected
                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                : 'border-[var(--line-strong)] bg-transparent'
            }`}
          >
            {blankSelected && <CheckIcon className="h-3 w-3" strokeWidth={2.5} />}
          </span>
        </button>

        {/* Built-in AgenTeam Templates — Side-by-Side Pixel Cards */}
        <div className="space-y-2.5">
          <div className="px-0.5">
            <span className="text-sm font-semibold text-[var(--ink)]">
              {t('newAgentPanel.agenteamTemplates.sectionTitle')}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {BUILTIN_TEAM_TEMPLATES.map((tpl) => {
              const isSelected = selectedOption === tpl.id;
              const isActiveScene = isSelected || hoveredId === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  autoFocus={tpl.id === defaultTemplateId}
                  disabled={disabled}
                  onClick={() => setSelectedOption(tpl.id)}
                  onDoubleClick={() => onOpenBuiltinTemplate(tpl)}
                  onMouseEnter={() => setHoveredId(tpl.id)}
                  onMouseLeave={() => setHoveredId((prev) => (prev === tpl.id ? null : prev))}
                  data-agenteam-template-card={tpl.id}
                  className={`group flex flex-col overflow-hidden rounded-xl border text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-default disabled:opacity-60 ${
                    isSelected
                      ? 'border-[var(--accent)] bg-[var(--paper-elevated)] ring-2 ring-[var(--accent-warm-subtle)]'
                      : 'border-[var(--line)] bg-[var(--paper)] hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  {/* Full-bleed pixel animation header */}
                  <div className="relative aspect-[128/76] w-full overflow-hidden border-b border-[var(--line)] bg-[var(--paper-inset)]">
                    <TemplatePixelScene
                      scene={tpl.id}
                      active={isActiveScene}
                      className="block h-full w-full"
                    />
                    <span
                      aria-hidden="true"
                      className={`absolute right-2.5 top-2.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                        isSelected
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)] shadow-sm'
                          : 'border-[var(--line-strong)] bg-[var(--paper-elevated)]/85'
                      }`}
                    >
                      {isSelected && <CheckIcon className="h-3 w-3" strokeWidth={2.5} />}
                    </span>
                  </div>

                  {/* Card body: title + 2 concise capability pills */}
                  <div className="flex flex-1 flex-col gap-2 px-3.5 py-3">
                    <span className="truncate text-sm font-semibold text-[var(--ink)]">
                      {t(tpl.nameKey)}
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
                        {t(tpl.leadTagKey)}
                      </span>
                      <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                        {t(tpl.memberTagKey)}
                      </span>
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Unified Footer */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--line)] px-6 py-3.5">
        <span className="min-w-0 truncate text-xs text-[var(--ink-muted)]" data-new-agent-selected-summary>
          {t('newAgentPanel.team.selectedLabel', { name: selectedLabel })}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={disabled}
            className="rounded-full px-4 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            {t('newAgentPanel.template.cancel')}
          </button>
          <button
            type="button"
            onClick={handleNext}
            disabled={disabled}
            data-new-agent-next
            className="flex items-center gap-1 rounded-full bg-[var(--button-primary-bg)] px-5 py-2 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
          >
            <span>{t('newAgentPanel.team.nextButton')}</span>
            <ChevronRightIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </>
  );
}

// ---------- blank team detail pieces ----------

function PathLine({
  draft,
  previewLeaf,
  disabled,
  onChange,
}: {
  draft: TeamDraft;
  previewLeaf: string;
  disabled: boolean;
  onChange?: () => void;
}) {
  const { t } = useTranslation('launcher');
  let parent: string;
  let leaf: string;
  const fixedFolder = draft.location !== 'default' && draft.folderPath ? draft.folderPath : null;
  const parentDir = teamParentDir(draft) ?? '';
  if (fixedFolder !== null) {
    ({ parent, leaf } = splitPathForDisplay(shortenPathForDisplay(fixedFolder)));
  } else {
    const shortParent = shortenPathForDisplay(parentDir);
    parent = shortParent ? `${shortParent.replace(/[\\/]+$/, '')}${displaySeparator(shortParent)}` : '';
    leaf = previewLeaf || '…';
  }
  return (
    <div className="mt-2 flex min-w-0 items-center gap-1.5 pl-0.5 text-sm text-[var(--ink-muted)]" data-new-agent-panel-path>
      <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
      <span className="min-w-0 flex-1 truncate" title={fixedFolder ?? `${parentDir}${displaySeparator(parentDir)}${leaf}`}>
        {parent}
        <span className="font-medium text-[var(--ink)]">{leaf}</span>
      </span>
      {onChange && (
        <button
          type="button"
          onClick={onChange}
          disabled={disabled}
          className="shrink-0 rounded-md bg-[var(--button-secondary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
        >
          {t('newAgentPanel.changePath')}
        </button>
      )}
    </div>
  );
}

const TEAM_LOCATIONS: readonly TeamLocation[] = ['default', 'new', 'existing'];
const TEAM_LOCATION_LABEL_KEYS = {
  default: 'newAgentPanel.team.locationDefault',
  new: 'newAgentPanel.team.locationNew',
  existing: 'newAgentPanel.team.locationExisting',
} as const;

function TeamOptions({
  draft,
  disabled,
  onSelectLocation,
}: {
  draft: TeamDraft;
  disabled: boolean;
  onSelectLocation: (location: TeamLocation) => void;
}) {
  const { t } = useTranslation('launcher');
  return (
    <div className="mt-5 flex flex-col gap-4" data-new-agent-panel-team-options>
      <div>
        <div className="mb-2 text-xs font-medium text-[var(--ink-muted)]" id="new-team-location-label">{t('newAgentPanel.team.locationLabel')}</div>
        <div role="radiogroup" aria-labelledby="new-team-location-label" className="grid grid-cols-3 gap-1 rounded-[10px] bg-[var(--paper-inset)] p-1">
          {TEAM_LOCATIONS.map((location) => {
            const selected = draft.location === location;
            return (
              <button
                key={location}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onSelectLocation(location)}
                className={`h-8 rounded-[8px] px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-60 ${
                  selected
                    ? 'bg-[var(--paper-elevated)] font-medium text-[var(--ink)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                {t(TEAM_LOCATION_LABEL_KEYS[location])}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function BlankTeamInstructionNotice({
  draft,
  detected,
}: {
  draft: TeamDraft;
  detected: CheckedPaths | null;
}) {
  const { t } = useTranslation('launcher');
  const adopting = draft.location === 'existing' && !!draft.folderPath;
  const instructionFile = adopting && detected ? detectProjectInstructionFile(detected) : null;
  if (!instructionFile) return null;
  return (
    <div className="mt-4 flex items-center gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3.5 py-2.5">
      <FileCheckIcon className="h-4 w-4 shrink-0 text-[var(--success)]" />
      <span className="text-sm font-medium text-[var(--success)]">
        {t('newAgentPanel.local.capInstructionsFoundTitle', { file: instructionFile })}
      </span>
    </div>
  );
}
