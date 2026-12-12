import {
  imageUnderstandingRuntimeProviderId,
  type ImageUnderstandingModelOption,
  type ImageUnderstandingRuntimeType,
} from '../../../shared/official-tools';
import type {
  RuntimeDetections,
  RuntimeModelInfo,
  RuntimeSource,
} from '../../../shared/types/runtime';
import { runtimeModelCatalogPath } from '@/utils/runtimeModelCatalog';
import { normalizeAntigravityRuntimeModels } from '@/utils/antigravityCatalog';

/** Picker group labels stay terse; the runtime name already carries the meaning. */
export const VISION_RUNTIME_GROUP_LABELS: Record<string, string> = {
  'antigravity:system-cli': 'Antigravity（CLI）',
  'codex:system-cli': 'Codex（CLI）',
  'codex:managed-provider': 'Codex（托管）',
  'claude-code:system-cli': 'Claude Code（CLI）',
};

export interface VisionRuntimeCatalogSource {
  runtimeType: ImageUnderstandingRuntimeType;
  runtimeSource?: RuntimeSource;
  models: readonly RuntimeModelInfo[];
}

/**
 * Project installed-runtime catalogues into vision picker options. Runtime
 * catalogues publish no modality metadata, so every offered row is marked
 * `runtime` and the user's explicit save is the confirmation — matching the
 * unknown-modality policy already used for custom provider rows.
 */
export function buildVisionRuntimeModelOptions(
  sources: readonly VisionRuntimeCatalogSource[],
): ImageUnderstandingModelOption[] {
  const options: ImageUnderstandingModelOption[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const models = source.runtimeType === 'antigravity'
      ? normalizeAntigravityRuntimeModels(source.models as RuntimeModelInfo[])
      : source.models;
    const providerId = imageUnderstandingRuntimeProviderId(
      source.runtimeType,
      source.runtimeSource,
    );
    const providerName =
      VISION_RUNTIME_GROUP_LABELS[
        `${source.runtimeType}:${source.runtimeSource ?? 'system-cli'}`
      ] ?? source.runtimeType;
    for (const model of models) {
      const modelId = model.value?.trim();
      if (!modelId) continue;
      const key = `${providerId}\u0000${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({
        providerId,
        providerName,
        model: modelId,
        modelName: model.displayName?.trim() || modelId,
        capabilityConfidence: 'runtime',
        runtimeType: source.runtimeType,
        ...(source.runtimeSource ? { runtimeSource: source.runtimeSource } : {}),
      });
    }
  }
  return options;
}

export interface VisionRuntimeCatalogRequest {
  detections: RuntimeDetections;
  /** Managed Codex is signed in and installed, so its catalogue is meaningful. */
  managedCodexAvailable: boolean;
  /** Same Sidecar client the Settings page already uses for `/api/runtime/models`. */
  fetchModels: (path: string) => Promise<{ models?: RuntimeModelInfo[] }>;
}

/**
 * Discover runtime-backed vision models without spawning anything when the
 * runtime is absent. Catalogues are already cached server-side (including the
 * durable cross-Sidecar cache), so opening the dialog stays cheap. A failing
 * runtime is dropped from the list instead of failing the whole picker.
 */
export async function loadVisionRuntimeModelOptions(
  input: VisionRuntimeCatalogRequest,
): Promise<ImageUnderstandingModelOption[]> {
  const requests: Array<{
    runtimeType: ImageUnderstandingRuntimeType;
    runtimeSource: RuntimeSource;
    detected: boolean;
  }> = [
    {
      runtimeType: 'antigravity',
      runtimeSource: 'system-cli',
      detected: input.detections.antigravity.installed === true,
    },
    {
      runtimeType: 'codex',
      runtimeSource: 'system-cli',
      detected: input.detections.codex.installed === true,
    },
    {
      runtimeType: 'codex',
      runtimeSource: 'managed-provider',
      detected: input.managedCodexAvailable,
    },
    {
      runtimeType: 'claude-code',
      runtimeSource: 'system-cli',
      detected: input.detections['claude-code'].installed === true,
    },
  ];

  const results = await Promise.allSettled(
    requests
      .filter(request => request.detected)
      .map(async (request): Promise<VisionRuntimeCatalogSource> => {
        const response = await input.fetchModels(
          runtimeModelCatalogPath(request.runtimeType, request.runtimeSource),
        );
        return {
          runtimeType: request.runtimeType,
          runtimeSource: request.runtimeType === 'codex' ? request.runtimeSource : undefined,
          models: Array.isArray(response.models) ? response.models : [],
        };
      }),
  );

  return buildVisionRuntimeModelOptions(
    results
      .filter((result): result is PromiseFulfilledResult<VisionRuntimeCatalogSource> =>
        result.status === 'fulfilled')
      .map(result => result.value),
  );
}
