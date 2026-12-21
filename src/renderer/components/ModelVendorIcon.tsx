import baichuanIcon from '@/assets/model-icons/baichuan-color.svg';
import bailianIcon from '@/assets/model-icons/bailian-color.svg';
import claudeIcon from '@/assets/model-icons/claude-color.svg';
import cohereIcon from '@/assets/model-icons/cohere-color.svg';
import deepseekIcon from '@/assets/model-icons/deepseek-color.svg';
import doubaoIcon from '@/assets/model-icons/doubao-color.svg';
import geminiIcon from '@/assets/model-icons/gemini-color.svg';
import grokIcon from '@/assets/model-icons/grok.svg';
import hunyuanIcon from '@/assets/model-icons/hunyuan-color.svg';
import metaIcon from '@/assets/model-icons/meta-color.svg';
import minimaxIcon from '@/assets/model-icons/minimax-color.svg';
import mistralIcon from '@/assets/model-icons/mistral-color.svg';
import openaiIcon from '@/assets/model-icons/openai.svg';
import openrouterIcon from '@/assets/model-icons/openrouter.svg';
import perplexityIcon from '@/assets/model-icons/perplexity-color.svg';
import qwenIcon from '@/assets/model-icons/qwen-color.svg';
import siliconflowIcon from '@/assets/model-icons/siliconcloud-color.svg';
import sparkIcon from '@/assets/model-icons/spark-color.svg';
import stepfunIcon from '@/assets/model-icons/stepfun-color.svg';
import volcengineIcon from '@/assets/model-icons/volcengine-color.svg';
import xiaomiIcon from '@/assets/model-icons/xiaomimimo.svg';
import zenmuxIcon from '@/assets/model-icons/zenmux.svg';
import zhipuIcon from '@/assets/model-icons/zhipu-color.svg';
import antigravityIcon from '@/assets/runtime-icons/antigravity.png';
import { isOrgLlmProviderId } from '@/config/types';
import { LayersIcon } from '@/components/icons';

export type ModelVendor =
  | 'orchestrator'
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'kimi'
  | 'minimax'
  | 'doubao'
  | 'grok'
  | 'meta'
  | 'mistral'
  | 'perplexity'
  | 'stepfun'
  | 'hunyuan'
  | 'spark'
  | 'baichuan'
  | 'cohere'
  | 'bailian'
  | 'openrouter'
  | 'siliconflow'
  | 'volcengine'
  | 'xiaomi'
  | 'zenmux'
  | 'generic';

const OPENAI_O_SERIES_RE = /(?:^|[\s/_:-])o[134](?:$|[\s._:-])/;
const KIMI_K_SERIES_RE = /(?:^|[\s/_:-])k[23](?:$|[\s._:-])/;
const CLAUDE_ALIAS_RE = /(?:^|[\s/_:-])(?:sonnet|opus|haiku|fable)(?:$|[\s._:-])/;
const ARK_ENDPOINT_RE = /(?:^|[\s/_:-])(?:ep|ark)-/;
const META_VENDOR_RE = /(?:^|[\s/_:-])(?:meta|llama|codellama)(?:$|[\s._/:-])/;
const STEPFUN_MODEL_RE = /(?:^|[\s/_:-])step-(?:\d|[a-z])/;
const COHERE_COMMAND_RE = /(?:^|[\s/_:-])command-(?:r|a)(?:$|[\s._:-])/;
const PERPLEXITY_SONAR_RE = /(?:^|[\s/_:-])sonar(?:$|[\s._:-])/;

/**
 * Resolve a model's vendor family from its model ID and optional display name.
 * Orchestrator / Antigravity is checked ahead of Gemini so Orchestrator entries
 * always keep the Antigravity mark.
 */
export function resolveModelVendor(modelId: string, modelName?: string): ModelVendor {
  const haystack = `${modelId} ${modelName ?? ''}`.toLowerCase();

  if (haystack.includes('openrouter')) return 'openrouter';
  if (/siliconflow|siliconcloud|硅基流动/.test(haystack)) return 'siliconflow';
  if (/volcengine|火山方舟|火山引擎/.test(haystack)) return 'volcengine';
  if (/bailian|阿里云百炼/.test(haystack)) return 'bailian';
  if (haystack.includes('zenmux')) return 'zenmux';
  if (/xiaomi|\bmimo\b|小米/.test(haystack)) return 'xiaomi';

  if (haystack.includes('orchestrator') || haystack.includes('antigravity')) {
    return 'orchestrator';
  }
  if (haystack.includes('gemini')) {
    return 'gemini';
  }
  if (
    haystack.includes('claude') ||
    haystack.includes('anthropic') ||
    CLAUDE_ALIAS_RE.test(haystack)
  ) {
    return 'claude';
  }
  if (
    haystack.includes('gpt') ||
    haystack.includes('codex') ||
    haystack.includes('chatgpt') ||
    haystack.includes('openai') ||
    OPENAI_O_SERIES_RE.test(haystack)
  ) {
    return 'openai';
  }
  if (haystack.includes('deepseek')) {
    return 'deepseek';
  }
  if (
    haystack.includes('qwen') ||
    haystack.includes('qwq') ||
    haystack.includes('qvq') ||
    haystack.includes('通义')
  ) {
    return 'qwen';
  }
  if (
    haystack.includes('glm') ||
    haystack.includes('chatglm') ||
    haystack.includes('zai-org') ||
    haystack.includes('zhipu') ||
    haystack.includes('智谱')
  ) {
    return 'glm';
  }
  if (
    haystack.includes('kimi') ||
    haystack.includes('moonshot') ||
    KIMI_K_SERIES_RE.test(haystack)
  ) {
    return 'kimi';
  }
  if (haystack.includes('minimax') || haystack.includes('abab')) {
    return 'minimax';
  }
  if (
    haystack.includes('doubao') ||
    haystack.includes('豆包') ||
    haystack.includes('bytedance') ||
    ARK_ENDPOINT_RE.test(haystack)
  ) {
    return 'doubao';
  }
  if (haystack.includes('grok') || /\bxai\b/.test(haystack)) {
    return 'grok';
  }
  if (META_VENDOR_RE.test(haystack)) {
    return 'meta';
  }
  if (
    haystack.includes('mistral') ||
    haystack.includes('mixtral') ||
    haystack.includes('codestral') ||
    haystack.includes('pixtral') ||
    haystack.includes('ministral') ||
    haystack.includes('magistral') ||
    haystack.includes('devstral')
  ) {
    return 'mistral';
  }
  if (haystack.includes('perplexity') || PERPLEXITY_SONAR_RE.test(haystack)) {
    return 'perplexity';
  }
  if (
    haystack.includes('stepfun') ||
    haystack.includes('阶跃') ||
    STEPFUN_MODEL_RE.test(haystack)
  ) {
    return 'stepfun';
  }
  if (haystack.includes('hunyuan') || haystack.includes('混元')) {
    return 'hunyuan';
  }
  if (
    haystack.includes('spark') ||
    haystack.includes('星火') ||
    haystack.includes('iflytek') ||
    haystack.includes('讯飞')
  ) {
    return 'spark';
  }
  if (haystack.includes('baichuan') || haystack.includes('百川')) {
    return 'baichuan';
  }
  if (haystack.includes('cohere') || COHERE_COMMAND_RE.test(haystack)) {
    return 'cohere';
  }
  return 'generic';
}

/** Provider groups describe the service, independent of model order. */
export function resolveProviderIconHint(provider: {
  id: string;
  vendor?: string;
  name: string;
  models: readonly { model: string; modelName?: string }[];
}): ModelVendor {
  const single = provider.models.length === 1 ? provider.models[0] : undefined;
  // Hub projects the default (or first) model's vendor onto the organization.
  if (isOrgLlmProviderId(provider.id)) {
    return single ? resolveModelVendor(single.model, single.modelName) : 'generic';
  }

  const brand = resolveModelVendor(provider.id, [provider.vendor, provider.name].join(' '));
  if (brand === 'generic' && single && !provider.name.trim() && !provider.vendor?.trim()) {
    return resolveModelVendor(single.model, single.modelName);
  }
  return brand;
}

interface StaticVendorAsset {
  src: string;
  /** Monochrome dark SVG marks invert automatically under `.dark` theme. */
  invertInDark?: boolean;
  /** Raster app icons use the same rounded tile corners as RuntimeIcon. */
  rounded?: boolean;
}

const VENDOR_ASSETS: Partial<Record<ModelVendor, StaticVendorAsset>> = {
  bailian: { src: bailianIcon },
  openrouter: { src: openrouterIcon, invertInDark: true },
  siliconflow: { src: siliconflowIcon },
  volcengine: { src: volcengineIcon },
  xiaomi: { src: xiaomiIcon, invertInDark: true },
  zenmux: { src: zenmuxIcon, invertInDark: true },
  orchestrator: { src: antigravityIcon, rounded: true },
  gemini: { src: geminiIcon },
  claude: { src: claudeIcon },
  openai: { src: openaiIcon, invertInDark: true },
  deepseek: { src: deepseekIcon },
  qwen: { src: qwenIcon },
  glm: { src: zhipuIcon },
  minimax: { src: minimaxIcon },
  doubao: { src: doubaoIcon },
  grok: { src: grokIcon, invertInDark: true },
  meta: { src: metaIcon },
  mistral: { src: mistralIcon },
  perplexity: { src: perplexityIcon },
  stepfun: { src: stepfunIcon },
  hunyuan: { src: hunyuanIcon },
  spark: { src: sparkIcon },
  baichuan: { src: baichuanIcon },
  cohere: { src: cohereIcon },
};

interface ModelVendorIconProps {
  modelId: string;
  modelName?: string;
  className?: string;
}

const BASE_CLASS = 'h-4 w-4 shrink-0';

export function ModelVendorIcon({ modelId, modelName, className }: ModelVendorIconProps) {
  const vendor = resolveModelVendor(modelId, modelName);
  const cls = className ? `${BASE_CLASS} ${className}` : BASE_CLASS;

  // Kimi's official @lobehub/icons-static-svg `kimi-color.svg` combines a blue
  // dot (#1783FF) with a `currentColor` K mark. Rendering the official two-path
  // SVG inline preserves the brand blue dot while letting the K adapt to dark mode.
  if (vendor === 'kimi') {
    return (
      <svg
        aria-hidden="true"
        data-vendor="kimi"
        viewBox="0 0 24 24"
        className={`${cls} text-[var(--ink)]`}
      >
        <path
          d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z"
          fill="#1783FF"
        />
        <path
          d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"
          fill="currentColor"
        />
      </svg>
    );
  }

  const asset = VENDOR_ASSETS[vendor];
  if (asset) {
    const imgCls = [
      cls,
      'object-contain',
      asset.rounded ? 'rounded-[23%]' : '',
      asset.invertInDark ? 'dark:invert' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <img
        src={asset.src}
        alt=""
        aria-hidden="true"
        data-vendor={vendor}
        draggable={false}
        className={imgCls}
      />
    );
  }

  return (
    <LayersIcon
      aria-hidden="true"
      data-vendor="generic"
      className={`${cls} text-[var(--ink-muted)]`}
    />
  );
}
