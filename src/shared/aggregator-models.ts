import type { ModelEntity, Provider } from './config-types';
import type { ModelsDevModel } from './models-dev-entry';

export function isDynamicAggregator(id: string) {
  return id === 'openrouter' || id === 'zenmux';
}

const families = [
  'anthropic', 'google', 'openai', 'deepseek', 'bytedance', 'minimax', 'moonshotai', 'z-ai',
  'qwen', 'x-ai',
];

function family(id: string) {
  const vendor = id.split('/')[0].toLowerCase();
  switch (vendor) {
    case 'volcengine': return 'bytedance';
    case 'zhipu': case 'zai': case 'zhipuai': return 'z-ai';
    case 'moonshot': return 'moonshotai';
    default: return vendor;
  }
}

export function aggregatorChoices(models: ModelEntity[]): Pick<Provider, 'models' | 'primaryModel' | 'modelAliases'> {
  const find = (pattern: RegExp) => models.find(m => pattern.test(m.model))?.model;
  const primaryModel = find(/^anthropic\/.*sonnet/i) ?? find(/^openai\/gpt/i)
    ?? find(/^google\/.*pro/i) ?? models[0]?.model ?? '';
  return {
    models, primaryModel,
    modelAliases: primaryModel ? {
      sonnet: primaryModel,
      opus: find(/^anthropic\/.*opus/i) ?? primaryModel,
      haiku: find(/flash|lite|mini\b|haiku/i) ?? primaryModel,
    } : undefined,
  };
}

// Prefer a full-size chat model over a later economy variant. Within each tier
// use the publication date, never catalog insertion order.
function tier(id: string) {
  if (/(?:^|[-/.])(lite|mini|nano|flashx?|haiku|small|fast|air|instant)(?:[-/.]|$)/i.test(id)) return 2;
  return 0;
}

function preference(id: string) {
  if (/sonnet/i.test(id)) return 0;
  return /opus|pro\b|gpt-\d/i.test(id) ? 1 : 2;
}

export function selectAggregatorModels(entries: readonly ModelsDevModel[]) {
  const eligible = entries.filter(m =>
    /^[\w.-]+\/[\w./:-]+$/.test(m.id) && !m.deprecated && m.toolCall !== false
    && (!m.inputModalities || m.inputModalities.includes('text'))
    && (!m.outputModalities || m.outputModalities.includes('text'))
    && !/(?:^|[-/:._])(embed(?:ding)?s?|tts|asr|rerank|image|imagine|video|audio|realtime|transcribe|legacy|deprecated|free|moderation|whisper)(?:[-/:._]|$)/i.test(m.id)
  ).sort((a, b) => tier(a.id) - tier(b.id)
    || (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '')
    || preference(a.id) - preference(b.id)
    || a.id.localeCompare(b.id));
  const winners = new Map<string, ModelsDevModel>();
  for (const entry of eligible) {
    const vendor = family(entry.id);
    if (!winners.has(vendor)) winners.set(vendor, entry);
  }
  const order = [...new Set([...families, ...winners.keys()])];
  const models: ModelEntity[] = [];
  for (const vendor of order) {
    const entry = winners.get(vendor);
    if (!entry) continue;
    models.push({
      model: entry.id, modelName: entry.displayName ?? entry.id, modelSeries: vendor,
      contextLength: entry.contextLength, maxOutputTokens: entry.maxOutputTokens,
      inputModalities: entry.inputModalities, outputModalities: entry.outputModalities,
      releaseDate: entry.releaseDate, supportsThinking: entry.reasoning, source: 'discovered',
    });
    if (models.length === 10) break;
  }
  return aggregatorChoices(models);
}
