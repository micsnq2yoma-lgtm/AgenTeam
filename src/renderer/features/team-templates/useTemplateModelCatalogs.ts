import { useMemo } from 'react';

import { resolveInitialHelperModel } from '@/components/HelperModelPicker';
import { isProviderAvailable } from '@/config/configService';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useConfig } from '@/hooks/useConfig';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  filterVisibleProvidersForModelMenu,
} from '@/utils/antigravityCatalog';
import { openExternal } from '@/utils/openExternal';
import { clampEffortForProviderModel } from '@/utils/reasoningEffortClamp';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { CC_MODELS } from '../../../shared/types/runtime';
import type { DefaultModelSelection } from './builtinTemplates';
import type {
  TemplateAntigravityCatalog,
  TemplateExternalCliCatalog,
} from './TemplateConfigView';

/** Model catalogs and the default selection shared by every team-member picker. */
export function useTemplateModelCatalogs(enabled: boolean) {
  const { config, providers = [], apiKeys = {}, providerVerifyStatus = {} } = useConfig();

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

  const runtimeDetection = useRuntimeDetections(enabled);
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: enabled && runtimeDetection.detections.antigravity.installed,
    onRedetect: runtimeDetection.retry,
  });
  const codexCliCatalog = useRuntimeModelCatalog(
    'codex',
    enabled && runtimeDetection.detections.codex.installed && !hasManagedCodexProvider,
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

  return {
    visibleProviders,
    runtimeDetections: runtimeDetection.detections,
    antigravityCatalog: templateAntigravityCatalog,
    codexCliCatalog: templateCodexCliCatalog,
    defaultModelSelection,
    prefersAntigravityDefault,
  };
}
