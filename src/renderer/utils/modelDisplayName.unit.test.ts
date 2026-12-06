import { describe, expect, it } from 'vitest';
import type { Provider } from '@/config/types';
import {
  formatAntigravityModelDisplayName,
  stripAntigravityEffortDisplaySuffix,
} from '../../shared/antigravityModels';
import {
  findRuntimeModel,
  formatFallbackModelDisplayName,
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
  resolveRuntimeModelDisplayName,
} from './modelDisplayName';
import {
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from './antigravityCatalog';

const ANTIGRAVITY_COLD_MODELS = [
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
  { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
  { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
  { value: 'claude-sonnet-5-5-low', displayName: 'Claude Sonnet 5.5 (Low)' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)' },
  { value: 'gemini-pro-orchestrator-argon', displayName: 'Orchestrator (Argon)' },
];

describe('modelDisplayName & Antigravity casing consistency', () => {
  it('formats cold Antigravity slugs cleanly before the catalog loads (matching live agy display names)', () => {
    expect(formatAntigravityModelDisplayName('gemini-4-neon-medium')).toBe('Gemini 4 Neon');
    expect(formatAntigravityModelDisplayName('gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(formatAntigravityModelDisplayName('GEMINI-4-NEON-HIGH')).toBe('Gemini 4 Neon');
    expect(formatAntigravityModelDisplayName('gemini-4-carbon-low')).toBe('Gemini 4 Carbon');
    expect(formatAntigravityModelDisplayName('gemini-4-hydrogen-xhigh')).toBe('Gemini 4 Hydrogen');
    expect(formatAntigravityModelDisplayName('claude-opus-5-5-high')).toBe('Claude Opus 5.5');
    expect(formatAntigravityModelDisplayName('claude-sonnet-5-5-medium')).toBe('Claude Sonnet 5.5');
    expect(formatAntigravityModelDisplayName('gemini-pro-orchestrator-neon')).toBe('Orchestrator (Neon)');
    expect(formatAntigravityModelDisplayName('gemini-pro-orchestrator')).toBe('Orchestrator (Carbon)');
    expect(formatAntigravityModelDisplayName('gemini-pro-orchestrator-argon')).toBe('Orchestrator (Argon)');
    // Future unknown official families still format cleanly without leaking bare lowercase slugs
    expect(formatAntigravityModelDisplayName('gemini-4-xenon-high')).toBe('Gemini 4 Xenon');
    expect(formatAntigravityModelDisplayName('gemini-pro-orchestrator-xenon')).toBe('Orchestrator (Xenon)');
    expect(formatAntigravityModelDisplayName('claude-opus-6-0-medium')).toBe('Claude Opus 6.0');
    // Arbitrary unknown placeholder/custom IDs are preserved verbatim
    expect(formatAntigravityModelDisplayName('saved-model')).toBe('saved-model');
  });

  it('never leaks bare lowercase slugs from stripAntigravityEffortDisplaySuffix', () => {
    expect(stripAntigravityEffortDisplaySuffix(undefined, 'gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(stripAntigravityEffortDisplaySuffix('gemini-4-neon', 'gemini-4-neon')).toBe('Gemini 4 Neon');
    expect(stripAntigravityEffortDisplaySuffix('Gemini 4 Neon (Medium)', 'gemini-4-neon')).toBe('Gemini 4 Neon');
  });

  it('matches Antigravity models case-insensitively and across cold slug / folded family boundaries', () => {
    const families = normalizeAntigravityRuntimeModels(ANTIGRAVITY_COLD_MODELS);
    expect(findAntigravityRuntimeModel(families, 'gemini-4-neon-medium')?.displayName).toBe('Gemini 4 Neon');
    expect(findAntigravityRuntimeModel(families, 'GEMINI-4-NEON-HIGH')?.displayName).toBe('Gemini 4 Neon');
    expect(findAntigravityRuntimeModel(families, 'Gemini-4-Neon')?.displayName).toBe('Gemini 4 Neon');
    expect(findAntigravityRuntimeModel(families, 'CLAUDE-OPUS-5-5-MEDIUM')?.displayName).toBe('Claude Opus 5.5');
    expect(findAntigravityRuntimeModel(families, 'GEMINI-PRO-ORCHESTRATOR-NEON')?.displayName).toBe('Orchestrator (Neon)');
  });

  it('prefers loaded catalog displayName as authority while keeping cold-to-hot transition flicker-free', () => {
    // Cold state (catalog empty)
    expect(resolveAntigravityModelDisplayName([], 'gemini-4-neon-medium', '默认')).toBe('Gemini 4 Neon');
    expect(resolveAntigravityModelDisplayName([], 'gemini-pro-orchestrator', '默认')).toBe('Orchestrator (Carbon)');

    // Hot state (catalog authoritative displayName wins even if customized upstream)
    const customCatalog = [
      { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon Preview' },
    ];
    expect(resolveAntigravityModelDisplayName(customCatalog, 'gemini-4-neon-medium', '默认')).toBe(
      'Gemini 4 Neon Preview',
    );
  });

  it('resolves Codex, Claude Code, and Builtin provider models case-insensitively', () => {
    const codexModels = [
      { value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true },
      { value: 'gpt-5.4', displayName: 'GPT-5.4' },
    ];
    expect(findRuntimeModel(codexModels, 'GPT-5.3-CODEX', 'codex')?.displayName).toBe('GPT-5.3-Codex');
    expect(resolveRuntimeModelDisplayName(codexModels, 'GPT-5.4', '默认', 'codex')).toBe('GPT-5.4');
    // Cold Codex fallback before catalog loads
    expect(resolveRuntimeModelDisplayName([], 'gpt-5.3-codex', '默认', 'codex')).toBe('GPT-5.3-Codex');

    const ccModels = [
      { value: 'sonnet', displayName: 'Sonnet', isDefault: true },
      { value: 'opus', displayName: 'Opus' },
    ];
    expect(resolveRuntimeModelDisplayName(ccModels, 'SONNET', '默认', 'claude-code')).toBe('Sonnet');
    expect(resolveRuntimeModelDisplayName([], 'opus', '默认', 'claude-code')).toBe('Opus');

    const builtinProvider = {
      id: 'anthropic-sub',
      name: 'Anthropic',
      vendor: 'Anthropic',
      cloudProvider: '官方',
      type: 'subscription',
      primaryModel: 'claude-sonnet-4-6',
      isBuiltin: true,
      config: {},
      models: [
        { model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' },
        { model: 'claude-opus-4-6', modelName: 'Claude Opus 4.6' },
      ],
    } as Provider;

    expect(resolveProviderModelDisplayName(builtinProvider, 'CLAUDE-SONNET-4-6')).toBe('Claude Sonnet 4.6');
    expect(resolveProviderModelDisplayName(builtinProvider, 'claude-opus-4-6')).toBe('Claude Opus 4.6');
    expect(resolveProviderModelDisplayName(null, 'claude-sonnet-4-6')).toBe('Claude Sonnet 4.6');
    expect(formatFallbackModelDisplayName('deepseek-v3.2')).toBe('DeepSeek V3.2');
    expect(formatFallbackModelDisplayName('Custom MixedCase Model')).toBe('Custom MixedCase Model');
    // Custom API model IDs without explicit modelName keep exact dropdown casing
    expect(formatFallbackModelDisplayName('explicit-api-model')).toBe('explicit-api-model');
    expect(resolveProviderModelDisplayName(
      { ...builtinProvider, models: [{ model: 'explicit-api-model', modelName: '' }] } as Provider,
      'explicit-api-model',
    )).toBe('explicit-api-model');
  });
});
