import type { ModelEntity } from '@/config/types';
import { REASONING_EFFORT_DEFAULT, reasoningEffortChoices } from '../../shared/reasoningEffort';

export type ModelEffortPolicy = Pick<
  ModelEntity,
  'supportsThinking' | 'hideReasoningEffort' | 'supportedReasoningEfforts' | 'defaultReasoningEffort'
>;

/**
 * Resolve the clamped reasoningEffort for the active model when switching
 * models or syncing an updated Hub catalog policy. Returns `undefined` if the
 * current effort is already valid.
 */
export function resolveClampedReasoningEffortForModel(args: {
  reasoningEffort: string;
  inputUsesExternalRuntimeControls: boolean;
  managedProviderRuntimeActive: boolean;
  runtime: string;
  apiProtocol: 'anthropic' | 'openai' | undefined;
  providerId: string | undefined;
  model: string | undefined;
  baseUrl: string | undefined;
  modelEntity?: ModelEffortPolicy;
}): string | undefined {
  if (args.reasoningEffort === REASONING_EFFORT_DEFAULT) return undefined;
  if (args.inputUsesExternalRuntimeControls || args.managedProviderRuntimeActive) return undefined;

  if (args.modelEntity?.hideReasoningEffort === true || args.modelEntity?.supportsThinking === false) {
    return REASONING_EFFORT_DEFAULT;
  }

  if (args.modelEntity?.supportedReasoningEfforts !== undefined) {
    const allowed = args.modelEntity.supportedReasoningEfforts
      .map((option) => option.reasoningEffort.trim())
      .filter(Boolean);
    if (allowed.length === 0) {
      return REASONING_EFFORT_DEFAULT;
    }
    if (allowed.includes(args.reasoningEffort)) {
      return undefined;
    }
    const defaultTier = args.modelEntity.defaultReasoningEffort?.trim();
    if (defaultTier && allowed.includes(defaultTier)) {
      return defaultTier;
    }
    return allowed[0];
  }

  const choices = reasoningEffortChoices(
    args.runtime === 'dsh' ? 'dsh' : 'builtin',
    args.apiProtocol,
    args.providerId,
    args.model,
    args.baseUrl,
  );
  const shouldReset = (!!choices && !choices.includes(args.reasoningEffort))
    || (args.runtime === 'dsh' && choices === null);
  return shouldReset ? REASONING_EFFORT_DEFAULT : undefined;
}

/**
 * Should the Chat page reset a selected 推理强度 to 'default' because the active provider's protocol
 * cannot carry it? (An OpenAI-only level left selected after switching to an Anthropic-protocol
 * provider would show as active while the wire silently sends the default.)
 *
 * Managed Codex is NOT protocol-bound: its choices come from the Codex model catalog (`ultra` and
 * other future tiers exist there), and the composer keeps builtin chrome, so it reaches this check
 * with `inputUsesExternalRuntimeControls === false`. Judging it against the OpenAI/SDK vocabulary
 * silently reset every catalog-only level (e.g. `ultra`) straight back to 'default'. Its model-change
 * path already clamps against the catalog (`reasoningEffortAfterModelChange`).
 */
export function shouldResetEffortForProtocol(args: {
  reasoningEffort: string;
  inputUsesExternalRuntimeControls: boolean;
  managedProviderRuntimeActive: boolean;
  runtime: string;
  apiProtocol: 'anthropic' | 'openai' | undefined;
  providerId: string | undefined;
  model: string | undefined;
  baseUrl: string | undefined;
  modelEntity?: ModelEffortPolicy;
}): boolean {
  return resolveClampedReasoningEffortForModel(args) !== undefined;
}
