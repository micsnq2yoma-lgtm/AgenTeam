import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MANAGED_CODEX_PROVIDER, PRESET_PROVIDERS } from '@/config/types';
import { ModelVendorIcon, resolveProviderIconHint, resolveModelVendor, type ModelVendor } from './ModelVendorIcon';

describe('resolveModelVendor', () => {
  it.each<[string, string | undefined, ModelVendor]>([
    // Orchestrator / Antigravity keeps Antigravity mark (takes precedence over Gemini)
    ['orchestrator-neon', 'Orchestrator (Neon)', 'orchestrator'],
    ['MODEL_PLACEHOLDER_M99', 'Orchestrator (Carbon)', 'orchestrator'],
    ['antigravity-default', 'Antigravity', 'orchestrator'],
    ['antigravity/gemini-orchestrator', 'Orchestrator', 'orchestrator'],
    // Gemini
    ['gemini-4-neon', 'Gemini 4 Neon', 'gemini'],
    ['MODEL_PLACEHOLDER_M18', 'Gemini 4 Carbon', 'gemini'],
    ['google/gemini-3.6-flash', undefined, 'gemini'],
    // Claude (full IDs + aliases used by Claude Code / sub-agents)
    ['claude-opus-5-6', 'Claude Opus 5.6', 'claude'],
    ['claude-sonnet-5-6', 'Claude Sonnet 5.6', 'claude'],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'claude'],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 'claude'],
    ['anthropic/claude-haiku-4-5', undefined, 'claude'],
    ['sonnet', 'Sonnet', 'claude'],
    ['opus', 'Opus', 'claude'],
    ['haiku', 'Haiku', 'claude'],
    // OpenAI / GPT / Codex / o-series
    ['gpt-5.4-codex', 'GPT-5.4 Codex', 'openai'],
    ['gpt-4o', undefined, 'openai'],
    ['o1-mini', 'o1-mini', 'openai'],
    ['o3-pro', undefined, 'openai'],
    ['openai/o4-mini', undefined, 'openai'],
    ['chatgpt-4o-latest', undefined, 'openai'],
    ['codex-mini', undefined, 'openai'],
    // DeepSeek
    ['deepseek-flash', 'DeepSeek-V4.1-Flash', 'deepseek'],
    ['Pro/deepseek-ai/DeepSeek-V4-Pro', undefined, 'deepseek'],
    // Qwen / 通义
    ['qwen3-235b', 'Qwen3 235B', 'qwen'],
    ['qwq-32b', undefined, 'qwen'],
    ['通义千问-Max', undefined, 'qwen'],
    // GLM / 智谱
    ['glm-5.3-flash', 'GLM-5.3 Flash', 'glm'],
    ['chatglm-4', undefined, 'glm'],
    ['Pro/zai-org/GLM-5.1', undefined, 'glm'],
    // Kimi / Moonshot
    ['kimi-k3', 'Kimi K3', 'kimi'],
    ['Pro/moonshotai/Kimi-K2.6', undefined, 'kimi'],
    ['k3-256k', 'K3 256K', 'kimi'],
    // MiniMax
    ['MiniMax-M3', 'MiniMax M3', 'minimax'],
    ['abab6.5s-chat', undefined, 'minimax'],
    // Doubao / Ark
    ['doubao-seed-2.0-code', '豆包 Seed 2.0 Code', 'doubao'],
    ['ep-20260401-abcde', undefined, 'doubao'],
    // Grok / xAI
    ['grok-4.5', 'Grok 4.5', 'grok'],
    ['xai/grok-composer-2.5-fast', undefined, 'grok'],
    // Meta / Llama
    ['meta-llama/llama-4-maverick', 'Llama 4 Maverick', 'meta'],
    ['codellama-70b', undefined, 'meta'],
    // Mistral
    ['mistral-large-latest', 'Mistral Large', 'mistral'],
    ['codestral-2501', undefined, 'mistral'],
    ['mixtral-8x22b', undefined, 'mistral'],
    // Perplexity
    ['perplexity/sonar-pro', 'Sonar Pro', 'perplexity'],
    ['sonar-reasoning', undefined, 'perplexity'],
    // StepFun
    ['step-2-16k', '阶跃星辰 Step-2', 'stepfun'],
    ['stepfun/step-1v', undefined, 'stepfun'],
    // Hunyuan
    ['hunyuan-turbos', '腾讯混元 TurboS', 'hunyuan'],
    // Spark
    ['spark-4.0-ultra', '讯飞星火 4.0', 'spark'],
    // Baichuan
    ['baichuan4-air', '百川 4 Air', 'baichuan'],
    // Cohere
    ['cohere/command-r-plus', 'Command R+', 'cohere'],
    ['command-a-03-2025', undefined, 'cohere'],
    ['openrouter google/gemini', undefined, 'openrouter'],
    ['硅基流动 GLM', undefined, 'siliconflow'],
    ['SiliconCloud deepseek', undefined, 'siliconflow'],
    ['火山引擎 doubao', undefined, 'volcengine'],
    ['火山方舟 claude', undefined, 'volcengine'],
    ['阿里云百炼 qwen', undefined, 'bailian'],
    ['ZenMux Gemini', undefined, 'zenmux'],
    ['Xiaomi Claude', undefined, 'xiaomi'],
    ['mimo-v2.5-pro', 'MiMo V2.5 Pro', 'xiaomi'],
    ['custom-local-llm', 'Custom Model', 'generic'],
    ['zenmux', 'ZenMux', 'zenmux'],
  ])('maps (%s, %s) -> %s', (modelId, modelName, expected) => {
    expect(resolveModelVendor(modelId, modelName)).toBe(expected);
  });
});

describe('ModelVendorIcon', () => {
  const cases: Array<[string, string | undefined, ModelVendor]> = [
    ['gemini-4-neon', 'Gemini 4 Neon', 'gemini'],
    ['orchestrator-neon', 'Orchestrator (Neon)', 'orchestrator'],
    ['claude-opus-5-6', 'Claude Opus 5.6', 'claude'],
    ['claude-sonnet-5-6', 'Claude Sonnet 5.6', 'claude'],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'claude'],
    ['gpt-5.4-codex', 'GPT-5.4 Codex', 'openai'],
    ['deepseek-v4-pro', 'DeepSeek-V4-Pro', 'deepseek'],
    ['qwen3-max', 'Qwen3 Max', 'qwen'],
    ['glm-5.3', 'GLM-5.3', 'glm'],
    ['kimi-k3', 'Kimi K3', 'kimi'],
    ['MiniMax-M3', 'MiniMax M3', 'minimax'],
    ['doubao-seed-2.0', 'Doubao Seed 2.0', 'doubao'],
    ['grok-4.5', 'Grok 4.5', 'grok'],
    ['meta-llama/llama-4-maverick', 'Llama 4', 'meta'],
    ['mistral-large', 'Mistral Large', 'mistral'],
    ['perplexity/sonar-pro', 'Sonar Pro', 'perplexity'],
    ['step-2-16k', 'Step-2', 'stepfun'],
    ['hunyuan-turbos', 'Hunyuan', 'hunyuan'],
    ['spark-4.0-ultra', 'Spark 4.0', 'spark'],
    ['baichuan4-air', 'Baichuan 4', 'baichuan'],
    ['cohere/command-r-plus', 'Command R+', 'cohere'],
    ['custom-model', 'Custom Model', 'generic'],
    ['zenmux', 'ZenMux', 'zenmux'],
  ];

  it.each(cases)('renders an aria-hidden icon with data-vendor=%s for %s', (modelId, modelName, expected) => {
    const { container } = render(<ModelVendorIcon modelId={modelId} modelName={modelName} />);
    const el = container.querySelector(`[data-vendor="${expected}"]`);
    expect(el).not.toBeNull();
    expect(el).toHaveAttribute('aria-hidden', 'true');
    expect(el).toHaveClass('h-4', 'w-4', 'shrink-0');
  });

  it('applies dark:invert to monochrome dark brand marks', () => {
    for (const [modelId, vendor] of [
      ['gpt-5.4-codex', 'openai'],
      ['grok-4.5', 'grok'],
      ['openrouter', 'openrouter'],
      ['xiaomi', 'xiaomi'],
      ['zenmux', 'zenmux'],
    ] as const) {
      const { container } = render(<ModelVendorIcon modelId={modelId} />);
      const img = container.querySelector(`img[data-vendor="${vendor}"]`);
      expect(img).not.toBeNull();
      expect(img).toHaveClass('dark:invert');
    }
  });

  it('keeps Kimi brand blue dot while adapting K glyph via currentColor', () => {
    const { container } = render(<ModelVendorIcon modelId="kimi-k3" />);
    const svg = container.querySelector('svg[data-vendor="kimi"]');
    expect(svg).not.toBeNull();
    expect(svg).toHaveClass('text-[var(--ink)]');
    const paths = svg?.querySelectorAll('path');
    expect(paths).toHaveLength(2);
    expect(paths?.[0]).toHaveAttribute('fill', '#1783FF');
    expect(paths?.[1]).toHaveAttribute('fill', 'currentColor');
  });

  it('uses the Antigravity PNG asset for Orchestrator without raw letter A SVG', () => {
    const { container } = render(<ModelVendorIcon modelId="orchestrator-neon" modelName="Orchestrator (Neon)" />);
    const img = container.querySelector('img[data-vendor="orchestrator"]');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBeTruthy();
    expect(container.querySelector('svg')).toBeNull();
  });
});

describe('provider brands', () => {
  const expected: Record<string, ModelVendor> = {
    'anthropic-sub': 'claude', 'anthropic-api': 'claude', 'codex-sub': 'openai',
    'xai-sub': 'grok', 'antigravity-sub': 'orchestrator', 'google-gemini': 'gemini',
    deepseek: 'deepseek', moonshot: 'kimi', 'moonshot-coding': 'kimi',
    zhipu: 'glm', 'zhipu-ai': 'glm', minimax: 'minimax',
    'xiaomi-mimo': 'xiaomi', 'xiaomi-mimo-token-plan': 'xiaomi',
    volcengine: 'volcengine', 'volcengine-api': 'volcengine',
    siliconflow: 'siliconflow', zenmux: 'zenmux',
    'aliyun-bailian-coding': 'bailian', openrouter: 'openrouter',
  };

  it.each([...PRESET_PROVIDERS, MANAGED_CODEX_PROVIDER])('renders $id independently of model order', (provider) => {
    const { container } = render(<ModelVendorIcon modelId={resolveProviderIconHint(provider)} />);
    expect(container.querySelector('[data-vendor]')).toHaveAttribute('data-vendor', expected[provider.id]);
  });

  it('keeps a single organization model and avoids guessing from mixed catalogs', () => {
    const provider = { id: 'org:eentmzk', name: 'EENT', vendor: 'DeepSeek', models: [{ model: 'deepseek-v4' }] };
    expect(resolveProviderIconHint(provider)).toBe('deepseek');
    const models = [...provider.models, { model: 'google/gemini-3.1-pro-preview' }];
    expect(resolveProviderIconHint({ ...provider, models })).toBe('generic');
    expect(resolveProviderIconHint({ id: 'custom', name: 'Proxy', models })).toBe('generic');
    expect(resolveProviderIconHint({ id: 'custom', name: '', models: provider.models })).toBe('deepseek');
  });

  it.each([
    ['google/gemini-3.1-pro-preview', 'gemini'],
    ['anthropic/claude-sonnet-4.6', 'claude'],
    ['Pro/zai-org/GLM-5.1', 'glm'],
  ])('keeps the model brand on %s rows', (model, vendor) => {
    const { container } = render(<ModelVendorIcon modelId={model} />);
    expect(container.querySelector('img')).toHaveAttribute('data-vendor', vendor);
  });
});
