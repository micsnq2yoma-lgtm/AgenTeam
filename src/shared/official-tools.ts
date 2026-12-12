export const IMAGE_UNDERSTANDING_TOOL_ID = 'image-understanding' as const;
export const SPEECH_RECOGNITION_TOOL_ID = 'speech-recognition' as const;
export const KNOWLEDGE_TOOL_ID = 'knowledge' as const;
export const MAIL_TOOL_ID = 'mail' as const;

export type OfficialToolId =
  | typeof IMAGE_UNDERSTANDING_TOOL_ID
  | typeof SPEECH_RECOGNITION_TOOL_ID
  | typeof KNOWLEDGE_TOOL_ID
  | typeof MAIL_TOOL_ID;

import type { RuntimeSource, RuntimeType } from './types/runtime';

/** External runtimes that can carry an image turn end-to-end. */
export type ImageUnderstandingRuntimeType = Extract<
  RuntimeType,
  'antigravity' | 'claude-code' | 'codex'
>;

const IMAGE_UNDERSTANDING_RUNTIME_TYPES: readonly ImageUnderstandingRuntimeType[] = [
  'antigravity',
  'claude-code',
  'codex',
];

/** Synthetic picker group id for a runtime-backed selection. */
export const IMAGE_UNDERSTANDING_RUNTIME_PROVIDER_PREFIX = 'runtime:';

export function isImageUnderstandingRuntimeType(
  value: unknown,
): value is ImageUnderstandingRuntimeType {
  return (
    typeof value === 'string' &&
    (IMAGE_UNDERSTANDING_RUNTIME_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Group id used by the picker for runtime-backed models. Provider-backed
 * selections keep their real provider id, so the two namespaces never collide.
 */
export function imageUnderstandingRuntimeProviderId(
  runtimeType: ImageUnderstandingRuntimeType,
  runtimeSource?: RuntimeSource,
): string {
  return runtimeSource
    ? `${IMAGE_UNDERSTANDING_RUNTIME_PROVIDER_PREFIX}${runtimeType}:${runtimeSource}`
    : `${IMAGE_UNDERSTANDING_RUNTIME_PROVIDER_PREFIX}${runtimeType}`;
}

export interface ImageUnderstandingToolSettings {
  providerId?: string;
  model?: string;
  /**
   * Runtime-backed selection. When set, the vision turn runs through the
   * installed CLI runtime instead of a provider; `providerId` stays empty.
   */
  runtimeType?: ImageUnderstandingRuntimeType;
  runtimeSource?: RuntimeSource;
}

export type ImageUnderstandingCapabilityConfidence =
  | 'declared'
  | 'inferred'
  | 'unknown'
  /** Offered by a runtime catalogue; modality metadata is not published. */
  | 'runtime';

export type ImageUnderstandingCapabilitySource =
  | 'provider'
  | 'preset'
  | 'custom'
  | 'discovered'
  | 'modelsdev'
  | 'litellm';

export interface ImageUnderstandingModelOption {
  providerId: string;
  providerName: string;
  model: string;
  modelName: string;
  capabilityConfidence: ImageUnderstandingCapabilityConfidence;
  capabilitySource?: ImageUnderstandingCapabilitySource;
  /** Present when this option is served by an installed CLI runtime. */
  runtimeType?: ImageUnderstandingRuntimeType;
  runtimeSource?: RuntimeSource;
}

export interface OfficialToolSettings {
  imageUnderstanding?: ImageUnderstandingToolSettings;
}

export interface OfficialToolDefinition {
  id: OfficialToolId;
  name: string;
  description: string;
  badge: 'CLI';
  cliGroup: 'vision' | 'speech' | 'kb' | 'mail';
  /** One representative command shown on the Toolbox card. */
  cliExample: string;
  requiresConfig: boolean;
}

export const OFFICIAL_TOOLS: readonly OfficialToolDefinition[] = [
  {
    id: IMAGE_UNDERSTANDING_TOOL_ID,
    name: '图片理解',
    description: '使用已配置的多模态模型分析图片，帮助文本主模型看懂截图、照片和图表。',
    badge: 'CLI',
    cliGroup: 'vision',
    cliExample: 'agenteam vision analyze --image <path>',
    requiresConfig: true,
  },
  {
    id: SPEECH_RECOGNITION_TOOL_ID,
    name: '语音识别',
    description: '经用户同意，将当前团队的音频附件上传到 AgenTeam Hub 转写。',
    badge: 'CLI',
    cliGroup: 'speech',
    cliExample: 'agenteam speech transcribe --file <path>',
    requiresConfig: false,
  },
  {
    id: KNOWLEDGE_TOOL_ID,
    name: 'Knowledge base',
    description: 'Search and read sources from knowledge bases bound to the Session.',
    badge: 'CLI',
    cliGroup: 'kb',
    cliExample: 'agenteam kb search <query>',
    requiresConfig: false,
  },
  {
    id: MAIL_TOOL_ID,
    name: '邮箱',
    description: '只读检索与阅读已连接邮箱，并在原账号草稿箱保存回复草稿；不发送、不删除、不移动、不标已读。',
    badge: 'CLI',
    cliGroup: 'mail',
    cliExample: 'agenteam mail search --since 7d',
    requiresConfig: false,
  },
] as const;

export const TOGGLEABLE_OFFICIAL_TOOLS = OFFICIAL_TOOLS.filter(
  tool => tool.id !== KNOWLEDGE_TOOL_ID,
);

/**
 * Knowledge is not an `enabledOfficialToolIds` toggle: its activation is owned
 * by knowledge-base bindings and it is surfaced through the AgenTeam optional
 * feature list. Callers that route a feature toggle through the official-tool
 * settings path must skip it and use the unified plugin toggle instead.
 */
export function isToggleableOfficialToolId(id: string | undefined | null): boolean {
  if (!id) return false;
  return TOGGLEABLE_OFFICIAL_TOOLS.some(tool => tool.id === id);
}

const OFFICIAL_TOOL_ID_SET = new Set<string>(OFFICIAL_TOOLS.map(tool => tool.id));

export function isOfficialToolId(value: unknown): value is OfficialToolId {
  return typeof value === 'string' && OFFICIAL_TOOL_ID_SET.has(value);
}

export function normalizeOfficialToolIds(value: unknown): OfficialToolId[] {
  if (!Array.isArray(value)) return [];
  const ids: OfficialToolId[] = [];
  const seen = new Set<OfficialToolId>();
  for (const item of value) {
    if (!isOfficialToolId(item) || seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

export function isImageUnderstandingToolConfigured(
  settings: OfficialToolSettings | undefined,
): boolean {
  const selection = settings?.imageUnderstanding;
  const model = selection?.model?.trim();
  if (!model) return false;
  // Runtime-backed selections carry no provider id; the runtime is the executor.
  if (selection?.runtimeType) return isImageUnderstandingRuntimeType(selection.runtimeType);
  return Boolean(selection?.providerId?.trim());
}

/**
 * Read only an offering row's explicit image-input declaration.
 *
 * `undefined` is intentional: historical/custom model rows commonly omit
 * `inputModalities`, and an empty/invalid list carries no capability evidence.
 * Callers must not collapse that unknown state into explicit text-only.
 */
export function getExplicitImageInputSupport(
  model: { inputModalities?: unknown } | null | undefined,
): boolean | undefined {
  if (!model || !Array.isArray(model.inputModalities)) return undefined;
  const modalities = model.inputModalities
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.trim().toLowerCase());
  if (modalities.length === 0) return undefined;
  return modalities.includes('image');
}

/**
 * Product policy for an explicitly selected image-understanding helper model:
 * unknown rows remain selectable (saving is the user's confirmation), while an
 * offering that explicitly excludes image input remains unavailable.
 */
export function isImageUnderstandingModelSelectable(
  model: { inputModalities?: unknown } | null | undefined,
): boolean {
  if (!model) return false;
  return getExplicitImageInputSupport(model) !== false;
}
