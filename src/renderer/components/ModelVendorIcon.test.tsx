import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ModelVendorIcon, resolveModelVendor, type ModelVendor } from './ModelVendorIcon';

describe('resolveModelVendor', () => {
  it.each<[string, string | undefined, ModelVendor]>([
    // Orchestrator / Antigravity keeps Antigravity A mark (takes precedence over Gemini)
    ['orchestrator-neon', 'Orchestrator (Neon)', 'orchestrator'],
    ['MODEL_PLACEHOLDER_M99', 'Orchestrator (Carbon)', 'orchestrator'],
    ['antigravity-default', 'Antigravity', 'orchestrator'],
    ['antigravity/gemini-orchestrator', 'Orchestrator', 'orchestrator'],
    // Gemini
    ['gemini-4-neon', 'Gemini 4 Neon', 'gemini'],
    ['MODEL_PLACEHOLDER_M18', 'Gemini 4 Carbon', 'gemini'],
    ['google/gemini-3.6-flash', undefined, 'gemini'],
    // Claude (full IDs + aliases used by Claude Code / sub-agents)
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
    // Unknown custom fallback (must NOT false-match o-series / k-series)
    ['mimo-v2.5-pro', 'MiMo V2.5 Pro', 'generic'],
    ['custom-local-llm', 'Custom Model', 'generic'],
  ])('maps (%s, %s) -> %s', (modelId, modelName, expected) => {
    expect(resolveModelVendor(modelId, modelName)).toBe(expected);
  });
});

describe('ModelVendorIcon', () => {
  const cases: Array<[string, string | undefined, ModelVendor]> = [
    ['gemini-4-neon', 'Gemini 4 Neon', 'gemini'],
    ['orchestrator-neon', 'Orchestrator (Neon)', 'orchestrator'],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'claude'],
    ['gpt-5.4-codex', 'GPT-5.4 Codex', 'openai'],
    ['deepseek-v4-pro', 'DeepSeek-V4-Pro', 'deepseek'],
    ['qwen3-max', 'Qwen3 Max', 'qwen'],
    ['glm-5.3', 'GLM-5.3', 'glm'],
    ['kimi-k3', 'Kimi K3', 'kimi'],
    ['MiniMax-M3', 'MiniMax M3', 'minimax'],
    ['doubao-seed-2.0', 'Doubao Seed 2.0', 'doubao'],
    ['grok-4.5', 'Grok 4.5', 'grok'],
    ['custom-model', 'Custom Model', 'generic'],
  ];

  it.each(cases)('renders an aria-hidden SVG with data-vendor=%s for %s', (modelId, modelName, expected) => {
    const { container } = render(<ModelVendorIcon modelId={modelId} modelName={modelName} />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('data-vendor', expected);
    expect(svg).toHaveClass('h-4', 'w-4', 'shrink-0');
  });

  it('uses unique linearGradient IDs across multiple Gemini icons', () => {
    const { container } = render(
      <>
        <ModelVendorIcon modelId="gemini-4-neon" modelName="Gemini 4 Neon" />
        <ModelVendorIcon modelId="gemini-4-carbon" modelName="Gemini 4 Carbon" />
      </>,
    );
    const gradients = Array.from(container.querySelectorAll('linearGradient'));
    expect(gradients).toHaveLength(2);
    expect(gradients[0].id).not.toBe('');
    expect(gradients[0].id).not.toBe(gradients[1].id);
  });
});
