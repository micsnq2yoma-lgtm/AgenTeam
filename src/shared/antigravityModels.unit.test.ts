import { describe, expect, it } from 'vitest';

import {
  antigravityFamiliesToRuntimeModels,
  classifyAntigravityModelProbeFailure,
  evaluateAntigravityReadiness,
  foldAntigravityModels,
  isAntigravityAuthErrorText,
  parseAcpConfigModelSelection,
  parseAgyModelsOutput,
  resolveAcpModelSelection,
  resolveAntigravityCatalogReadiness,
  splitAntigravityModelSlug,
  type AcpConfigOption,
} from './antigravityModels';

/**
 * Exact 20 cold slugs observed from official `agy v1.5.25` in Phase 0 PoC-4.
 */
const POC4_RAW_AGY_MODELS_OUTPUT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'gemini-pro-orchestrator-argon\tOrchestrator (Argon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n');

describe('antigravityModels (Phase 0 PoC-4 contract)', () => {
  it('parses all 20 real agy models lines and ignores status headers', () => {
    const entries = parseAgyModelsOutput(POC4_RAW_AGY_MODELS_OUTPUT);
    expect(entries).toHaveLength(20);
    expect(entries[0]).toEqual({ slug: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' });
    expect(entries[11]).toEqual({ slug: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' });
  });

  it('splits effort suffixes cleanly while preserving unsuffixed orchestrator IDs', () => {
    expect(splitAntigravityModelSlug('gemini-4-neon-xhigh')).toEqual({
      familyId: 'gemini-4-neon',
      effort: 'xhigh',
    });
    expect(splitAntigravityModelSlug('claude-opus-5-5-high')).toEqual({
      familyId: 'claude-opus-5-5',
      effort: 'high',
    });
    expect(splitAntigravityModelSlug('gemini-pro-orchestrator-neon')).toEqual({
      familyId: 'gemini-pro-orchestrator-neon',
    });
    expect(splitAntigravityModelSlug('gemini-pro-orchestrator')).toEqual({
      familyId: 'gemini-pro-orchestrator',
    });
    expect(splitAntigravityModelSlug('gemini-pro-orchestrator-argon')).toEqual({
      familyId: 'gemini-pro-orchestrator-argon',
    });
  });

  it('folds all 20 PoC-4 slugs into the exact 8 ACP model families with accurate effort tiers', () => {
    const families = foldAntigravityModels(POC4_RAW_AGY_MODELS_OUTPUT);

    expect(families.map(f => ({
      id: f.id,
      displayName: f.displayName,
      efforts: f.supportedReasoningEfforts,
      defaultEffort: f.defaultReasoningEffort,
      rawCount: f.rawSlugs.length,
    }))).toEqual([
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        rawCount: 4,
      },
      {
        id: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        rawCount: 3,
      },
      {
        id: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        rawCount: 4,
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        displayName: 'Orchestrator (Neon)',
        efforts: [],
        defaultEffort: undefined,
        rawCount: 1,
      },
      {
        id: 'gemini-pro-orchestrator',
        displayName: 'Orchestrator (Carbon)',
        efforts: [],
        defaultEffort: undefined,
        rawCount: 1,
      },
      {
        id: 'gemini-pro-orchestrator-argon',
        displayName: 'Orchestrator (Argon)',
        efforts: [],
        defaultEffort: undefined,
        rawCount: 1,
      },
      {
        id: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'low',
        rawCount: 3,
      },
      {
        id: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'low',
        rawCount: 3,
      },
    ]);
  });

  it('parses hot ACP configOptions with and without thought_level (Orchestrator)', () => {
    const neonConfig: AcpConfigOption[] = [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'thought_level',
        currentValue: 'xhigh',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ];
    expect(parseAcpConfigModelSelection(neonConfig)).toEqual({
      modelId: 'gemini-4-neon',
      thoughtLevel: 'xhigh',
      hasThoughtLevelOption: true,
      supportedThoughtLevels: ['low', 'medium', 'high', 'xhigh'],
      families: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
      ],
    });

    const orchestratorConfig: AcpConfigOption[] = [
      {
        id: 'model',
        currentValue: 'gemini-pro-orchestrator-neon',
        options: [
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      { id: 'mode', currentValue: 'default', options: [] },
    ];
    expect(parseAcpConfigModelSelection(orchestratorConfig)).toEqual({
      modelId: 'gemini-pro-orchestrator-neon',
      thoughtLevel: undefined,
      hasThoughtLevelOption: false,
      supportedThoughtLevels: [],
      families: [{ id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' }],
    });
  });

  it('safely downgrades unsupported efforts and returns thoughtLevel: undefined for 0-tier families', () => {
    const families = foldAntigravityModels(POC4_RAW_AGY_MODELS_OUTPUT);

    // gemini-4-carbon does not support xhigh -> downgrades cleanly to high
    expect(resolveAcpModelSelection({
      model: 'gemini-4-carbon',
      requestedEffort: 'xhigh',
      families,
    })).toEqual({
      modelId: 'gemini-4-carbon',
      thoughtLevel: 'high',
      coldSlug: 'gemini-4-carbon-high',
      downgraded: true,
    });

    // Orchestrator has no thought_level -> explicitly returns thoughtLevel: undefined
    expect(resolveAcpModelSelection({
      model: 'gemini-pro-orchestrator-neon',
      requestedEffort: 'high',
      families,
    })).toEqual({
      modelId: 'gemini-pro-orchestrator-neon',
      thoughtLevel: undefined,
      coldSlug: 'gemini-pro-orchestrator-neon',
      downgraded: true,
    });

    // Cold slug with effort suffix resolves cleanly to family + effort
    expect(resolveAcpModelSelection({
      model: 'gemini-4-hydrogen-xhigh',
      families,
    })).toEqual({
      modelId: 'gemini-4-hydrogen',
      thoughtLevel: 'xhigh',
      coldSlug: 'gemini-4-hydrogen-xhigh',
      downgraded: false,
    });

    // Hot configOptions without thought_level overrides even without catalog
    expect(resolveAcpModelSelection({
      model: 'gemini-pro-orchestrator',
      requestedEffort: 'medium',
      configOptions: [{ id: 'model', currentValue: 'gemini-pro-orchestrator', options: [] }],
    })).toEqual({
      modelId: 'gemini-pro-orchestrator',
      thoughtLevel: undefined,
      coldSlug: 'gemini-pro-orchestrator',
      downgraded: true,
    });
  });

  it('projects folded families to RuntimeModelInfo[] with Extra label for xhigh', () => {
    const families = foldAntigravityModels(POC4_RAW_AGY_MODELS_OUTPUT);
    const runtimeModels = antigravityFamiliesToRuntimeModels(families);
    expect(runtimeModels).toHaveLength(8);
    expect(runtimeModels[0]).toMatchObject({
      value: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      isDefault: true,
      defaultReasoningEffort: 'high',
    });
    expect(runtimeModels[0].supportedReasoningEfforts).toEqual([
      { reasoningEffort: 'low', description: 'Low' },
      { reasoningEffort: 'medium', description: 'Medium' },
      { reasoningEffort: 'high', description: 'High' },
      { reasoningEffort: 'xhigh', description: 'Extra' },
    ]);
    expect(runtimeModels[3].supportedReasoningEfforts).toEqual([]);
  });

  it('evaluates non-invasive readiness states accurately', () => {
    expect(evaluateAntigravityReadiness({ installed: false }).state).toBe('not_installed');

    expect(evaluateAntigravityReadiness({
      installed: true,
      binaryPath: 'C:/agy.exe',
      version: '1.0.0',
      acpHelpOutput: 'Usage: agy acp --stdio',
    }).state).toBe('protocol_outdated');

    expect(isAntigravityAuthErrorText('sign in service unreachable')).toBe(false);
    expect(isAntigravityAuthErrorText('Error: authentication required, please sign in')).toBe(true);
    expect(evaluateAntigravityReadiness({
      installed: true,
      binaryPath: 'C:/agy.exe',
      version: '1.5.25',
      acpHelpOutput: 'Usage: agy acp --process-per-session --stdio',
      modelsExitCode: 1,
      modelsStderr: 'Not authenticated. Please run agy login.',
    }).state).toBe('auth_required');

    expect(evaluateAntigravityReadiness({
      installed: true,
      binaryPath: 'C:/agy.exe',
      version: '1.5.25',
      acpHelpOutput: 'Usage: agy acp --process-per-session --stdio',
      modelsExitCode: 0,
      modelsOutput: POC4_RAW_AGY_MODELS_OUTPUT,
    })).toEqual({
      state: 'ready',
      binaryPath: 'C:/agy.exe',
      version: '1.5.25',
      supportsProcessPerSession: true,
    });
  });

  it('classifies non-auth probe failures as unavailable, never auth_required', () => {
    // Exact live failure observed on 2026-12-10 while the CLI itself could
    // chat normally over ACP.
    const eligibility = evaluateAntigravityReadiness({
      installed: true,
      binaryPath: 'C:/agy.exe',
      version: '1.5.28',
      acpHelpOutput: 'Usage: agy acp --process-per-session --stdio',
      modelsExitCode: 1,
      modelsStderr:
        'Fetching available models...\nError: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
    });
    expect(eligibility.state).toBe('unavailable');
    expect(eligibility.reason).toContain('Eligibility check failed');
    expect(eligibility.reason).not.toContain('authenticated');

    // Timeouts / proxy refusals / opaque failures follow the same path.
    expect(evaluateAntigravityReadiness({
      installed: true,
      supportsProcessPerSession: true,
      modelsExitCode: 1,
      modelsStderr: 'fetch failed: proxy connect ECONNREFUSED',
    }).state).toBe('unavailable');
    expect(evaluateAntigravityReadiness({
      installed: true,
      supportsProcessPerSession: true,
      modelsExitCode: 1,
    }).state).toBe('unavailable');

    // No exit status and no parsable catalogue is unavailable as well.
    expect(evaluateAntigravityReadiness({
      installed: true,
      supportsProcessPerSession: true,
      modelsOutput: '',
    }).state).toBe('unavailable');
  });

  it('classifies probe failure text without mistaking proxy auth for agy auth', () => {
    expect(classifyAntigravityModelProbeFailure({
      exitCode: 1,
      stderr: 'Not authenticated. Please run agy login.',
    })).toEqual({ kind: 'auth_required', detail: 'Not authenticated. Please run agy login.' });

    expect(classifyAntigravityModelProbeFailure({
      exitCode: 1,
      stderr: 'Error: Eligibility check failed: not available in your location.',
    })).toEqual({
      kind: 'unavailable',
      detail: 'Error: Eligibility check failed: not available in your location.',
    });

    expect(classifyAntigravityModelProbeFailure({
      exitCode: 1,
      stderr: '',
      output: '',
    })).toEqual({ kind: 'unavailable', detail: 'agy models exited with code 1' });
  });

  it('derives catalogue readiness: empty or failed catalogs are unavailable, not auth_required', () => {
    const base = { installed: true, binaryPath: 'C:/agy.exe', version: '1.5.28' };

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      modelCount: 0,
      fetchStatus: 'error',
      fetchErrorText: 'agy 模型目录获取失败：Error: Eligibility check failed: not available in your location.',
    })).toBe('unavailable');

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      modelCount: 0,
      fetchStatus: 'error',
      fetchErrorText: 'agy 未登录（not authenticated）：请在终端运行 agy 并完成登录，然后重试',
    })).toBe('auth_required');

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      modelCount: 0,
      fetchStatus: 'ready',
    })).toBe('unavailable');

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      modelCount: 0,
      loading: true,
    })).toBe('ready');

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      modelCount: 3,
    })).toBe('ready');

    expect(resolveAntigravityCatalogReadiness({
      installed: false,
      modelCount: 0,
    })).toBe('not_installed');

    expect(resolveAntigravityCatalogReadiness({
      ...base,
      protocolOutdated: true,
      modelCount: 0,
    })).toBe('protocol_outdated');
  });
});
